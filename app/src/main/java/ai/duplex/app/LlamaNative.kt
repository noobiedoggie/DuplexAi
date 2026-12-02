package ai.duplex.app

object LlamaNative {
    init { System.loadLibrary("duplex") }

    fun interface TokenSink { fun onToken(bytes: ByteArray) }

    external fun init(nativeLibDir: String)
    /** Returns null on success, else an error message. */
    external fun load(path: String, nCtx: Int): String?
    external fun unload()
    external fun stop()
    /** Returns stats JSON, or "error:<message>". */
    external fun generate(
        roles: Array<String>, contents: Array<String>,
        maxTokens: Int, temperature: Float, thinking: Boolean, sink: TokenSink,
    ): String
}
