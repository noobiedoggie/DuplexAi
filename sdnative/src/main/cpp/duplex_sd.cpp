// JNI bridge for on-device text-to-image with stable-diffusion.cpp.
#include <jni.h>
#include <android/log.h>
#include <cstring>
#include <string>
#include "stable-diffusion.h"

#define LOG_TAG "duplex-sd"

static sd_ctx_t *g_sd = nullptr;
static std::string g_path;
static std::string g_error;

struct ProgressCtx { JNIEnv *env; jobject sink; jmethodID method; };

static std::string to_std(JNIEnv *env, jstring s) {
    const char *c = env->GetStringUTFChars(s, nullptr);
    std::string out(c);
    env->ReleaseStringUTFChars(s, c);
    return out;
}

static void free_ctx() {
    if (g_sd) sd_ctx_free(g_sd);
    g_sd = nullptr;
    g_path.clear();
}

static bool fail(const char *what) {
    const char *e = sd_get_last_error();
    g_error = std::string(what) + (e && *e ? std::string(": ") + e : "");
    __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, "%s", g_error.c_str());
    return false;
}

static void on_progress(int step, int steps, float, void *data) {
    auto *p = (ProgressCtx *) data;
    if (p && p->sink) p->env->CallVoidMethod(p->sink, p->method, step, steps);
}

extern "C" JNIEXPORT jstring JNICALL
Java_ai_duplex_sd_SdNative_lastError(JNIEnv *env, jobject) { return env->NewStringUTF(g_error.c_str()); }

extern "C" JNIEXPORT void JNICALL
Java_ai_duplex_sd_SdNative_unload(JNIEnv *, jobject) { free_ctx(); }

extern "C" JNIEXPORT void JNICALL
Java_ai_duplex_sd_SdNative_cancel(JNIEnv *, jobject) { if (g_sd) sd_cancel_generation(g_sd, SD_CANCEL_ALL); }

// Returns [w(4) h(4) channels(4)] + pixel bytes, or null (see lastError()).
extern "C" JNIEXPORT jbyteArray JNICALL
Java_ai_duplex_sd_SdNative_generate(JNIEnv *env, jobject, jstring jpath, jstring jprompt, jstring jneg,
                                    jint width, jint height, jint steps, jfloat cfg, jlong seed,
                                    jstring jsampler, jint threads, jobject sink) {
    g_error.clear();
    std::string path = to_std(env, jpath);
    if (!g_sd || g_path != path) {
        free_ctx();
        sd_ctx_opt_t *co = sd_ctx_opt_create();
        bool ok = co && sd_opt_set_string(co, "model_path", path.c_str()) == SD_STATUS_OK &&
                  sd_opt_set_int(co, "n_threads", threads) == SD_STATUS_OK &&
                  sd_ctx_create(co, &g_sd) == SD_STATUS_OK;
        sd_opt_free(co);
        if (!ok) { fail("Could not load image model"); free_ctx(); return nullptr; }
        g_path = path;
    }

    ProgressCtx pc{env, sink, env->GetMethodID(env->GetObjectClass(sink), "onProgress", "(II)V")};
    sd_set_progress_callback(on_progress, &pc);

    std::string prompt = to_std(env, jprompt), neg = to_std(env, jneg), sampler = to_std(env, jsampler);
    sd_img_gen_opt_t *io = sd_img_gen_opt_create();
    sd_result_t *result = nullptr;
    bool ok = io && sd_opt_set_string(io, "prompt", prompt.c_str()) == SD_STATUS_OK &&
              sd_opt_set_string(io, "negative_prompt", neg.c_str()) == SD_STATUS_OK &&
              sd_opt_set_int(io, "width", width) == SD_STATUS_OK &&
              sd_opt_set_int(io, "height", height) == SD_STATUS_OK &&
              sd_opt_set_int(io, "seed", seed) == SD_STATUS_OK &&
              sd_opt_set_int(io, "sample.steps", steps) == SD_STATUS_OK &&
              sd_opt_set_float(io, "sample.guidance.txt_cfg", cfg) == SD_STATUS_OK &&
              sd_opt_set_string(io, "sample.method", sampler.c_str()) == SD_STATUS_OK;
    if (!ok) fail("Invalid image options");
    else if (sd_generate_image(g_sd, io, &result) != SD_STATUS_OK) ok = fail("Image generation failed");
    sd_opt_free(io);
    sd_set_progress_callback(nullptr, nullptr);
    if (!ok) { sd_result_free(result); return nullptr; }

    jbyteArray out = nullptr;
    if (sd_result_get_image_count(result) > 0) {
        const sd_tensor_t *img = sd_result_get_image(result, 0);  // shape [channels, w, h]
        int32_t hdr[3] = {(int32_t) sd_tensor_dim(img, 1), (int32_t) sd_tensor_dim(img, 2), (int32_t) sd_tensor_dim(img, 0)};
        size_t n = sd_tensor_byte_size(img);
        out = env->NewByteArray((jsize) (sizeof hdr + n));
        env->SetByteArrayRegion(out, 0, sizeof hdr, (const jbyte *) hdr);
        env->SetByteArrayRegion(out, sizeof hdr, (jsize) n, (const jbyte *) sd_tensor_data(img));
    } else {
        g_error = "The model returned no image";
    }
    sd_result_free(result);
    return out;
}
