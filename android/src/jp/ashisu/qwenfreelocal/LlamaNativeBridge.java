package jp.ashisu.qwenfreelocal;

/**
 * QwenFree ~Local: llama.cpp を内蔵したネイティブ ARM64 ライブラリ（libqwenfree_llama.so）への
 * 安全な Java ブリッジ。
 *
 * .so が同梱されていない通常 APK（Termux 併用版）でも System.loadLibrary() の
 * UnsatisfiedLinkError をここで握りつぶし、isAvailable() == false を返すため、
 * アプリは一切クラッシュしない。
 *
 * ネイティブ側の実装は android/native/qwenfree_llama_jni.cpp。
 * 使用する llama.cpp の API は b13638（commit cbe12fcefd4a7380bc3fafce8b91f6309e0f79f4）に固定。
 */
public final class LlamaNativeBridge {
    private static final boolean LOADED;
    private static final String LOAD_ERROR;

    static {
        boolean ok = false;
        String err = "";
        try {
            System.loadLibrary("qwenfree_llama");
            ok = true;
        } catch (UnsatisfiedLinkError e) {
            err = "libqwenfree_llama.so が同梱されていません（Termux 併用版ではネイティブ内蔵は使いません）";
        } catch (SecurityException e) {
            err = "ネイティブライブラリを読み込めませんでした（" + e.getClass().getSimpleName() + "）";
        } catch (Throwable t) {
            err = "ネイティブライブラリの読み込みに失敗しました（" + t.getClass().getSimpleName() + "）";
        }
        LOADED = ok;
        LOAD_ERROR = err;
    }

    private LlamaNativeBridge() {
    }

    /** 生成トークン（UTF-8 の完全な文字単位）を順番に受け取るコールバック */
    public interface TokenCallback {
        void onToken(String piece);
    }

    /** .so が読み込め、ネイティブ側がビルド済みのときだけ true */
    public static boolean isAvailable() {
        if (!LOADED) return false;
        try {
            return nativeIsBuilt();
        } catch (Throwable t) {
            return false;
        }
    }

    public static String getLoadError() {
        return LOAD_ERROR;
    }

    /** モデルを読み込み、ネイティブハンドル（>0）を返す。失敗時は 0（詳細は getLastError） */
    public static long loadModel(String modelPath, int nCtx, int nThreads) {
        if (!LOADED) return 0L;
        try {
            return nativeLoadModel(modelPath, nCtx, nThreads);
        } catch (Throwable t) {
            return 0L;
        }
    }

    public static void unloadModel(long handle) {
        if (!LOADED || handle == 0L) return;
        try {
            nativeUnloadModel(handle);
        } catch (Throwable ignored) {
        }
    }

    /**
     * 生成を実行して全文を返す。エラー時は null（詳細は getLastError）。
     * stop 要求時はそれまでに生成できた途中までの文字列を返す。
     */
    public static String generate(long handle, String prompt, int maxTokens,
                                  float temperature, float topP, TokenCallback callback) {
        if (!LOADED) return null;
        try {
            return nativeGenerate(handle, prompt, maxTokens, temperature, topP, callback);
        } catch (Throwable t) {
            return null;
        }
    }

    public static void requestStop() {
        if (!LOADED) return;
        try {
            nativeRequestStop();
        } catch (Throwable ignored) {
        }
    }

    public static String getLastError() {
        if (!LOADED) return LOAD_ERROR;
        try {
            String e = nativeGetLastError();
            return e == null ? "" : e;
        } catch (Throwable t) {
            return "ネイティブエラーを取得できませんでした";
        }
    }

    private static native boolean nativeIsBuilt();

    private static native long nativeLoadModel(String modelPath, int nCtx, int nThreads);

    private static native void nativeUnloadModel(long handle);

    private static native String nativeGenerate(long handle, String prompt, int maxTokens,
                                                 float temperature, float topP, Object callback);

    private static native void nativeRequestStop();

    private static native String nativeGetLastError();
}
