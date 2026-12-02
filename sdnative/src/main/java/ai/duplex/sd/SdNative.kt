package ai.duplex.sd

object SdNative {
    init { System.loadLibrary("duplexsd") }

    fun interface ProgressSink { fun onProgress(step: Int, steps: Int) }

    external fun generate(
        modelPath: String, prompt: String, negativePrompt: String,
        width: Int, height: Int, steps: Int, cfg: Float, seed: Long,
        sampler: String, threads: Int, sink: ProgressSink,
    ): ByteArray?

    external fun lastError(): String
    external fun cancel()
    external fun unload()
}
