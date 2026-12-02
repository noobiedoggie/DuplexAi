// JNI bridge: one loaded GGUF model, chat-templated generation, KV-cache prefix reuse.
#include <jni.h>
#include <android/log.h>
#include <unistd.h>
#include <atomic>
#include <chrono>
#include <string>
#include <vector>

#include "llama.h"
#include "common.h"
#include "chat.h"
#include "sampling.h"

#define LOG_TAG "duplex-llama"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

static llama_model *g_model = nullptr;
static llama_context *g_ctx = nullptr;
static common_chat_templates_ptr g_tmpls;
static std::vector<llama_token> g_cache;  // tokens currently held in the KV cache (seq 0)
static std::atomic<bool> g_stop{false};
static constexpr int BATCH = 512;

static jstring jstr(JNIEnv *env, const std::string &s) { return env->NewStringUTF(s.c_str()); }

static std::string to_std(JNIEnv *env, jstring s) {
    const char *c = env->GetStringUTFChars(s, nullptr);
    std::string out(c);
    env->ReleaseStringUTFChars(s, c);
    return out;
}

// Length of the longest prefix of s that ends on a complete UTF-8 character.
static size_t utf8_complete_len(const std::string &s) {
    size_t n = s.size();
    for (size_t back = 1; back <= 4 && back <= n; back++) {
        unsigned char c = (unsigned char) s[n - back];
        if ((c & 0xC0) == 0x80) continue;  // continuation byte, keep looking for the lead
        size_t need = (c & 0x80) == 0 ? 1 : (c & 0xE0) == 0xC0 ? 2 : (c & 0xF0) == 0xE0 ? 3 : 4;
        return back >= need ? n : n - back;
    }
    return n;
}

static void free_all() {
    g_tmpls.reset();
    if (g_ctx) llama_free(g_ctx);
    if (g_model) llama_model_free(g_model);
    g_ctx = nullptr;
    g_model = nullptr;
    g_cache.clear();
}

extern "C" JNIEXPORT void JNICALL
Java_ai_duplex_app_LlamaNative_init(JNIEnv *env, jobject, jstring libDir) {
    ggml_backend_load_all_from_path(to_std(env, libDir).c_str());
    llama_backend_init();
    LOGI("%s", llama_print_system_info());
}

// Returns null on success, an error message otherwise.
extern "C" JNIEXPORT jstring JNICALL
Java_ai_duplex_app_LlamaNative_load(JNIEnv *env, jobject, jstring jpath, jint n_ctx) {
    free_all();
    std::string path = to_std(env, jpath);
    llama_model_params mp = llama_model_default_params();
    g_model = llama_model_load_from_file(path.c_str(), mp);
    if (!g_model) return jstr(env, "Could not load model file (corrupt or unsupported): " + path);

    int cores = (int) sysconf(_SC_NPROCESSORS_ONLN);
    int threads = std::max(2, std::min(4, cores - 2));
    llama_context_params cp = llama_context_default_params();
    cp.n_ctx = std::min((uint32_t) n_ctx, (uint32_t) llama_model_n_ctx_train(g_model));
    cp.n_batch = BATCH;
    cp.n_ubatch = BATCH;
    cp.n_threads = threads;
    cp.n_threads_batch = threads;
    g_ctx = llama_init_from_model(g_model, cp);
    if (!g_ctx) {
        free_all();
        return jstr(env, "Not enough memory for this model. Try a smaller model or context size.");
    }
    g_tmpls = common_chat_templates_init(g_model, "");
    LOGI("loaded %s ctx=%u threads=%d", path.c_str(), llama_n_ctx(g_ctx), threads);
    return nullptr;
}

extern "C" JNIEXPORT void JNICALL
Java_ai_duplex_app_LlamaNative_unload(JNIEnv *, jobject) { free_all(); }

extern "C" JNIEXPORT void JNICALL
Java_ai_duplex_app_LlamaNative_stop(JNIEnv *, jobject) { g_stop = true; }

static int decode_range(common_batch &batch, const std::vector<llama_token> &toks, size_t from) {
    for (size_t i = from; i < toks.size(); i += BATCH) {
        batch.clear();
        size_t end = std::min(toks.size(), i + BATCH);
        for (size_t j = i; j < end; j++) batch.add(toks[j], (llama_pos) j, 0, j == toks.size() - 1);
        int rc = llama_process(g_ctx, LLAMA_PROCESS_TYPE_DECODE, batch.get());
        if (rc != 0) return rc;
    }
    return 0;
}

// Streams UTF-8 bytes to sink.onToken(byte[]). Returns a JSON stats string, or "error:<msg>".
extern "C" JNIEXPORT jstring JNICALL
Java_ai_duplex_app_LlamaNative_generate(JNIEnv *env, jobject, jobjectArray roles, jobjectArray contents,
                                        jint max_tokens, jfloat temp, jboolean thinking, jobject sink) {
    if (!g_ctx) return jstr(env, "error:No model loaded");
    g_stop = false;
    const llama_vocab *vocab = llama_model_get_vocab(g_model);

    common_chat_templates_inputs in;
    for (jsize i = 0; i < env->GetArrayLength(roles); i++) {
        common_chat_msg m;
        m.role = to_std(env, (jstring) env->GetObjectArrayElement(roles, i));
        m.content = to_std(env, (jstring) env->GetObjectArrayElement(contents, i));
        in.messages.push_back(m);
    }
    in.add_generation_prompt = true;
    in.enable_thinking = thinking;
    in.add_bos = llama_vocab_get_add_bos(vocab);

    common_chat_params params;
    try {
        params = common_chat_templates_apply(g_tmpls.get(), in);
    } catch (const std::exception &e) {
        LOGE("jinja template failed (%s), falling back to legacy template", e.what());
        in.use_jinja = false;
        params = common_chat_templates_apply(g_tmpls.get(), in);
    }

    // User text is tokenized without parsing special tokens, so it can't inject control tokens.
    std::vector<llama_token> toks;
    bool first = true;
    for (const auto &part : params.prompt.parts) {
        auto t = common_tokenize(vocab, part.text, first && in.add_bos, !part.is_input);
        toks.insert(toks.end(), t.begin(), t.end());
        first = false;
    }

    const int n_ctx = (int) llama_n_ctx(g_ctx);
    if ((int) toks.size() >= n_ctx - 32)
        return jstr(env, "error:This conversation is too long for the model's memory. Start a new chat or raise the context size in Settings.");
    int budget = std::min((int) max_tokens, n_ctx - (int) toks.size() - 1);

    // Reuse the KV cache for the shared prefix with the previous request.
    size_t n_past = 0;
    while (n_past < g_cache.size() && n_past < toks.size() && g_cache[n_past] == toks[n_past]) n_past++;
    if (n_past == toks.size()) n_past--;  // always re-decode the last token to get fresh logits
    llama_memory_t mem = llama_get_memory(g_ctx);
    if (!llama_memory_seq_rm(mem, 0, (llama_pos) n_past, -1)) {  // recurrent models can't trim
        llama_memory_clear(mem, false);
        n_past = 0;
    }
    g_cache.clear();

    auto t0 = std::chrono::steady_clock::now();
    common_batch batch(g_ctx);
    if (decode_range(batch, toks, n_past) != 0) {
        llama_memory_clear(mem, false);
        return jstr(env, "error:Decoding the prompt failed (out of memory?)");
    }
    g_cache = toks;
    auto t1 = std::chrono::steady_clock::now();

    jclass cls = env->GetObjectClass(sink);
    jmethodID on_token = env->GetMethodID(cls, "onToken", "([B)V");
    auto emit = [&](const std::string &s) {
        if (s.empty()) return;
        jbyteArray arr = env->NewByteArray((jsize) s.size());
        env->SetByteArrayRegion(arr, 0, (jsize) s.size(), (const jbyte *) s.data());
        env->CallVoidMethod(sink, on_token, arr);
        env->DeleteLocalRef(arr);
    };

    // Templates that pre-open the reasoning block (e.g. "<think>\n") need the tag echoed for the UI.
    std::string rendered = params.prompt.str();
    while (!rendered.empty() && isspace((unsigned char) rendered.back())) rendered.pop_back();
    if (!params.thinking_start_tag.empty() && rendered.size() >= params.thinking_start_tag.size() &&
        rendered.compare(rendered.size() - params.thinking_start_tag.size(), std::string::npos, params.thinking_start_tag) == 0)
        emit(params.thinking_start_tag);

    common_params_sampling sp;
    sp.temp = temp;
    common_sampler *smpl = common_sampler_init(g_model, sp);
    std::string pending;
    int n_gen = 0;
    const char *finish = "stop";
    while (true) {
        if (g_stop) { finish = "cancelled"; break; }
        if (n_gen >= budget) { finish = "length"; break; }
        llama_token tok = common_sampler_sample(smpl, g_ctx, -1);
        common_sampler_accept(smpl, tok, true);
        if (llama_vocab_is_eog(vocab, tok)) break;
        pending += common_token_to_piece(g_ctx, tok, false);
        size_t ok = utf8_complete_len(pending);
        emit(pending.substr(0, ok));
        pending.erase(0, ok);

        batch.clear();
        batch.add(tok, (llama_pos) g_cache.size(), 0, true);
        if (llama_process(g_ctx, LLAMA_PROCESS_TYPE_DECODE, batch.get()) != 0) { finish = "error"; break; }
        g_cache.push_back(tok);
        n_gen++;
    }
    emit(pending);
    common_sampler_free(smpl);

    auto t2 = std::chrono::steady_clock::now();
    double pp = std::chrono::duration<double>(t1 - t0).count();
    double tg = std::chrono::duration<double>(t2 - t1).count();
    char stats[256];
    snprintf(stats, sizeof stats,
             R"({"prompt_tokens":%d,"cached_tokens":%d,"tokens":%d,"prompt_s":%.2f,"gen_s":%.2f,"tps":%.2f,"finish":"%s"})",
             (int) toks.size(), (int) n_past, n_gen, pp, tg, tg > 0 ? n_gen / tg : 0.0, finish);
    return jstr(env, stats);
}
