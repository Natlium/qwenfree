package jp.ashisu.qwenfreelocal;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.View;
import android.view.WindowInsets;
import android.graphics.Insets;
import android.view.Window;
import android.webkit.DownloadListener;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.ValueCallback;
import android.webkit.JavascriptInterface;
import android.speech.RecognizerIntent;
import android.speech.tts.TextToSpeech;
import android.speech.tts.Voice;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.SecureRandom;
import java.util.Set;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.Map;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;
import android.widget.Toast;
import android.widget.FrameLayout;

public class MainActivity extends Activity {
    /* QwenFree ~Local: APK に同梱した単一 HTML（assets/index.html）を開く。
       外部の llama-server（http://127.0.0.1:8080/v1）へは cleartext 通信で接続する。 */
    private static final String HOME_URL = "file:///android_asset/index.html";
    private static final String HOME_PREFIX = "file:///android_asset/";
    private WebView webView;
    private ValueCallback<Uri[]> filePathCallback;
    private static final int FILE_CHOOSER_REQUEST = 1001;
    private static final int VOICE_REQUEST = 1002;
    private TextToSpeech tts;
    private boolean ttsReady = false;

    /* ---- v6.10.3: Termux RUN_COMMAND バックグラウンド連携 ---- */
    private static final String TERMUX_PACKAGE = "com.termux";
    private static final String TERMUX_RUN_COMMAND_SERVICE = "com.termux.app.RunCommandService";
    private static final String ACTION_RUN_COMMAND = "com.termux.RUN_COMMAND";
    private static final String ACTION_TERMUX_RESULT = "jp.ashisu.qwenfreelocal.TERMUX_RESULT";
    private static final String EXTRA_TERMUX_TOKEN = "jp.ashisu.qwenfreelocal.TERMUX_TOKEN";
    private static final String PERMISSION_RUN_COMMAND = "com.termux.permission.RUN_COMMAND";
    private static final int TERMUX_RESULT_REQUEST_CODE = 4201;
    private static final String TERMUX_RESULT_EXTRA = "result";
    /* 直前に送った RUN_COMMAND の結果照合用トークン（1回ごとに使い捨て） */
    private static volatile String sTermuxToken = null;
    private static WeakReference<MainActivity> sInstance = null;
    /* 引数は英数字と . _ - / のみ許可（シェルメタ文字は完全拒否） */
    private static final Pattern RE_TERMUX_REPO = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$");
    private static final Pattern RE_TERMUX_QUANT = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._-]*$");
    private static final Pattern RE_TERMUX_FILENAME = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._-]*[.]gguf$");
    private static final Pattern RE_TERMUX_URL = Pattern.compile("^https://huggingface[.]co/[A-Za-z0-9._/-]+$");
    private static final String TERMUX_SHELL_META = ";|&$`'\"()<>\\\n\r";

    /* ---- v6.10.4-ndk: ネイティブ llama.cpp ブリッジ（window.QwenFreeNative） ---- */
    private static final Pattern RE_NATIVE_FILENAME = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._-]*[.]gguf$");
    private static final Pattern RE_NATIVE_URL = Pattern.compile("^https://huggingface[.]co/[A-Za-z0-9._/-]+$");
    private static final long NATIVE_PROGRESS_INTERVAL_MS = 250L;
    private static final int NATIVE_MAX_PROMPT_CHARS = 24000;
    private static final int NATIVE_MAX_TOKENS = 2048;
    private static final int NATIVE_MAX_CTX = 8192;
    private final Object nativeStateLock = new Object();
    private long nativeModelHandle = 0L;
    private String nativeModelName = "";
    private volatile boolean nativeGenerating = false;
    private volatile boolean nativeLoading = false;
    private volatile boolean nativeStopRequested = false;
    private final AtomicBoolean nativeDownloading = new AtomicBoolean(false);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Window window = getWindow();
        window.setStatusBarColor(Color.BLACK);
        window.setNavigationBarColor(Color.BLACK);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            int flags = window.getDecorView().getSystemUiVisibility();
            flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            }
            window.getDecorView().setSystemUiVisibility(flags);
        }

        webView = new WebView(this);
        webView.setBackgroundColor(Color.BLACK);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setMediaPlaybackRequiresUserGesture(true);
        // QwenFree ~Local: 同梱のローカル資産（file:///android_asset/index.html）だけを開く。
        // 端末内の llama-server（http://127.0.0.1:8080/v1）へ fetch できるよう file:// からの
        // クロスオリジン通信を許可する（読み込む文書は APK に同梱された単一HTMLのみ）。
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(true);
        settings.setAllowUniversalAccessFromFileURLs(true);
        // ローカル HTTP（127.0.0.1:8080）への接続を許可（usesCleartextTraffic="true" と併用）
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUrl(request.getUrl().toString());
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleUrl(url);
            }
        });

        // QwenFree ~Local: Hugging Face の GGUF 直接ダウンロードなど、WebView 内で
        // ダウンロード扱いになった URL も外部ブラウザ／ダウンローダーへ安全に渡す。
        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimetype, long contentLength) {
                openExternal(url);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = callback;
                Intent intent = params.createIntent();
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(intent, FILE_CHOOSER_REQUEST);
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
                return true;
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog,
                                          boolean isUserGesture, Message resultMsg) {
                WebView transport = new WebView(MainActivity.this);
                transport.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                        openExternal(request.getUrl().toString());
                        return true;
                    }

                    @Override
                    @SuppressWarnings("deprecation")
                    public boolean shouldOverrideUrlLoading(WebView v, String url) {
                        openExternal(url);
                        return true;
                    }
                });
                WebView.WebViewTransport t = (WebView.WebViewTransport) resultMsg.obj;
                t.setWebView(transport);
                resultMsg.sendToTarget();
                return true;
            }
        });

        // Android 15のedge-to-edgeでステータスバーと被らないようinset分だけ余白を入れる
        final FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        root.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                int left, top, right, bottom;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    Insets bars = insets.getInsets(WindowInsets.Type.systemBars());
                    left = bars.left; top = bars.top; right = bars.right; bottom = bars.bottom;
                } else {
                    left = insets.getSystemWindowInsetLeft(); top = insets.getSystemWindowInsetTop();
                    right = insets.getSystemWindowInsetRight(); bottom = insets.getSystemWindowInsetBottom();
                }
                v.setPadding(left, top, right, bottom);
                return insets;
            }
        });

        webView.addJavascriptInterface(new Bridge(), "AndroidBridge");
        /* v6.10.3: Termux 裏ワンタップ導入ブリッジ（WebView の window.QwenFreeTermux） */
        webView.addJavascriptInterface(new TermuxBridge(), "QwenFreeTermux");
        /* v6.10.4-ndk: ネイティブ llama.cpp ブリッジ（WebView の window.QwenFreeNative） */
        webView.addJavascriptInterface(new NativeBridge(), "QwenFreeNative");
        sInstance = new WeakReference<MainActivity>(this);
        GenerationService.ensureChannels(this);
        if (Build.VERSION.SDK_INT >= 33) {
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1003);
        }
        tts = new TextToSpeech(this, new TextToSpeech.OnInitListener() {
            @Override
            public void onInit(int status) {
                if (status == TextToSpeech.SUCCESS) {
                    int r = tts.setLanguage(Locale.JAPANESE);
                    ttsReady = r != TextToSpeech.LANG_MISSING_DATA
                            && r != TextToSpeech.LANG_NOT_SUPPORTED;
                }
            }
        });

        setContentView(root);
        root.requestApplyInsets();

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(HOME_URL);
        }
    }

    /**
     * アプリ内（WebView）で開く URL か。false なら WebView がそのまま読み込む。
     * QwenFree ~Local: 同梱資産（file:///android_asset/ 配下）と内部スキーム（about/data/blob）だけを
     * WebView 内で扱い、外部 URL は外部ブラウザで開く。
     */
    private boolean isInAppUrl(String url) {
        if (url == null) return false;
        try {
            Uri uri = Uri.parse(url);
            String scheme = uri.getScheme();
            if (scheme == null) return false;
            String s = scheme.toLowerCase(Locale.ROOT);
            if ("file".equals(s)) return url.startsWith(HOME_PREFIX);
            return "about".equals(s) || "data".equals(s) || "blob".equals(s);
        } catch (Exception ignored) {
            return false;
        }
    }

    private boolean handleUrl(String url) {
        if (url == null) return true;
        // アプリ本体（room-chat）と内部スキームは WebView 内で処理する
        if (isInAppUrl(url)) return false;
        // 参考リンクなど外部 URL は従来どおり外部ブラウザで開く
        openExternal(url);
        return true;
    }

    /**
     * 外部ブラウザ等で開く。v6.5: http / https / mailto だけを許可する
     * （intent: や tel: などの任意スキームを AI 生成のリンクから起動させない）。
     */
    private void openExternal(String url) {
        if (!isExternalSchemeAllowed(url)) {
            Toast.makeText(this, "リンクを開けませんでした", Toast.LENGTH_SHORT).show();
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(this, "リンクを開けませんでした", Toast.LENGTH_SHORT).show();
        }
    }

    private boolean isExternalSchemeAllowed(String url) {
        if (url == null) return false;
        try {
            String scheme = Uri.parse(url).getScheme();
            if (scheme == null) return false;
            String s = scheme.toLowerCase(Locale.ROOT);
            return s.equals("http") || s.equals("https") || s.equals("mailto");
        } catch (Exception e) {
            return false;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == VOICE_REQUEST) {
            if (resultCode == RESULT_OK && data != null) {
                ArrayList<String> results =
                        data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
                if (results != null && !results.isEmpty()) {
                    // v6.5: 手書きのエスケープではなく org.json の引用符で埋め込む
                    //       （改行・\r・U+2028/U+2029 などもすべてエスケープされる）
                    String text = results.get(0);
                    if (text != null && text.length() > 2000) text = text.substring(0, 2000);
                    if (text != null && !text.isEmpty()) {
                        webView.evaluateJavascript(
                                "window.onVoiceResult && window.onVoiceResult("
                                        + JSONObject.quote(text) + ")", null);
                    }
                }
            }
            return;
        }
        if (requestCode == FILE_CHOOSER_REQUEST && filePathCallback != null) {
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int count = data.getClipData().getItemCount();
                    results = new Uri[count];
                    for (int i = 0; i < count; i++) {
                        results[i] = data.getClipData().getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
        }
    }

    /**
     * WebView のページから呼ばれるブリッジ。
     * v6.5: どのページ・どのサブフレームから呼ばれても連打で悪用されないように、
     *  - 文字数を制限する（title 60 / body 160 / speak 300 文字）
     *  - 制御文字・改行・U+2028/U+2029 を落として 1 行にする
     *  - メソッドごとにクールダウン（1.5〜2 秒）を入れる
     */
    public class Bridge {
        private static final long GAP_STATE_MS = 1000;
        private static final long GAP_NOTIFY_MS = 2000;
        private static final long GAP_SPEAK_MS = 1500;
        private static final long GAP_VOICE_MS = 1500;
        private static final long GAP_VOICE_SET_MS = 1000;
        private final Map<String, Long> lastCall = new HashMap<String, Long>();

        private synchronized boolean allow(String key, long gapMs) {
            long now = SystemClock.elapsedRealtime();
            Long prev = lastCall.get(key);
            if (prev != null && now - prev < gapMs) return false;
            lastCall.put(key, now);
            return true;
        }

        /** 制御文字（C0/C1）・改行・タブ・U+2028/U+2029 を落として、最大 max 文字にする */
        private String clean(String text, int max) {
            if (text == null) return "";
            StringBuilder sb = new StringBuilder(Math.min(text.length(), max));
            for (int i = 0; i < text.length() && sb.length() < max; i++) {
                char c = text.charAt(i);
                if (c < 0x20 || c == 0x7f || (c >= 0x80 && c <= 0x9f)
                        || c == '\u2028' || c == '\u2029') {
                    continue;
                }
                sb.append(c);
            }
            return sb.toString().trim();
        }

        @JavascriptInterface
        public void setGenerating(boolean generating) {
            if (!allow("setGenerating", GAP_STATE_MS)) return;
            Intent intent = new Intent(MainActivity.this, GenerationService.class);
            if (generating) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    startForegroundService(intent);
                } else {
                    startService(intent);
                }
            } else {
                stopService(intent);
            }
        }

        @JavascriptInterface
        public void notifyDone(String title, String body) {
            if (!allow("notifyDone", GAP_NOTIFY_MS)) return;
            String t = clean(title, 60);
            String b = clean(body, 160);
            if (t.isEmpty()) t = "QwenFree ~Local";
            GenerationService.notifyDone(MainActivity.this, t, b);
        }

        @JavascriptInterface
        public void startVoiceInput() {
            if (!allow("startVoiceInput", GAP_VOICE_MS)) return;
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                    intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                            RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                    intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "ja-JP");
                    intent.putExtra(RecognizerIntent.EXTRA_PROMPT, "話してください");
                    try {
                        startActivityForResult(intent, VOICE_REQUEST);
                    } catch (Exception e) {
                        Toast.makeText(MainActivity.this,
                                "音声入力を使えませんでした", Toast.LENGTH_SHORT).show();
                    }
                }
            });
        }

        @JavascriptInterface
        public String getVoices() {
            JSONArray arr = new JSONArray();
            if (tts != null) {
                try {
                    Set<Voice> voices = tts.getVoices();
                    if (voices != null) {
                        for (Voice v : voices) {
                            JSONObject o = new JSONObject();
                            o.put("name", v.getName());
                            o.put("locale", v.getLocale() != null
                                    ? v.getLocale().toLanguageTag() : "");
                            o.put("quality", v.getQuality());
                            arr.put(o);
                        }
                    }
                } catch (Exception ignored) {
                }
            }
            return arr.toString();
        }

        @JavascriptInterface
        public void setVoice(String name) {
            if (tts == null) return;
            if (!allow("setVoice", GAP_VOICE_SET_MS)) return;
            String wanted = clean(name, 120);
            if (wanted.isEmpty()) return;
            try {
                Set<Voice> voices = tts.getVoices();
                if (voices == null) return;
                for (Voice v : voices) {
                    if (wanted.equals(v.getName())) {
                        tts.setVoice(v);
                        return;
                    }
                }
            } catch (Exception ignored) {
            }
        }

        @JavascriptInterface
        public void speak(String text) {
            if (!allow("speak", GAP_SPEAK_MS)) return;
            String clipped = clean(text, 300);
            if (ttsReady && tts != null && !clipped.isEmpty()) {
                tts.speak(clipped, TextToSpeech.QUEUE_FLUSH, null, "qwenfree-answer");
            }
        }

        @JavascriptInterface
        public void stopSpeak() {
            if (!allow("stopSpeak", 500)) return;
            if (tts != null) tts.stop();
        }
    }

    /* ================================================================
       v6.10.3: Termux RUN_COMMAND バックグラウンド連携
       ================================================================ */

    /** Termux (com.termux) がインストールされているか（<queries> で可視化済み） */
    private boolean isTermuxInstalled() {
        try {
            getPackageManager().getPackageInfo(TERMUX_PACKAGE, 0);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private boolean hasTermuxPermission() {
        try {
            return checkSelfPermission(PERMISSION_RUN_COMMAND) == PackageManager.PERMISSION_GRANTED;
        } catch (Exception e) {
            return false;
        }
    }

    /** オンライン判定。取得不可なら null（WebView 側で navigator.onLine にフォールバック） */
    private Boolean queryOnline() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return null;
            Network active = cm.getActiveNetwork();
            if (active == null) return Boolean.FALSE;
            NetworkCapabilities caps = cm.getNetworkCapabilities(active);
            if (caps == null) return Boolean.FALSE;
            return Boolean.valueOf(caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET));
        } catch (Exception e) {
            return null;
        }
    }

    /** repo / quant / filename / url のホワイトリスト検証。問題があれば日本語メッセージ、OK なら null */
    static String validateTermuxSpec(String repo, String quant, String filename, String url) {
        if (repo == null || quant == null || filename == null || url == null) return "必要な項目が不足しています";
        if (hasShellMeta(repo) || hasShellMeta(quant) || hasShellMeta(filename) || hasShellMeta(url)) {
            return "使えない文字が含まれています";
        }
        if (repo.length() > 200 || quant.length() > 40 || filename.length() > 160 || url.length() > 400) {
            return "入力が長すぎます";
        }
        if (repo.contains("..") || quant.contains("..") || filename.contains("..")) return "使えない文字列が含まれています";
        if (!RE_TERMUX_REPO.matcher(repo).matches()) return "リポジトリ名が正しくありません";
        if (!RE_TERMUX_QUANT.matcher(quant).matches()) return "量子化名が正しくありません";
        if (!RE_TERMUX_FILENAME.matcher(filename).matches()) return "ファイル名が正しくありません（.gguf のみ）";
        if (!url.startsWith("https://huggingface.co/")) return "Hugging Face の https URL のみ許可されています";
        if (!RE_TERMUX_URL.matcher(url).matches()) return "URL に使えない文字が含まれています";
        String path = url.substring("https://huggingface.co/".length());
        if (path.contains("..") || path.contains("//")) return "URL が正しくありません";
        return null;
    }

    private static boolean hasShellMeta(String s) {
        if (s == null) return true;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '\n' || c == '\r' || c < 0x20 || TERMUX_SHELL_META.indexOf(c) >= 0) return true;
        }
        return false;
    }

    /** Termux で実行するバックグラウンド安全・べき等なインストールスクリプト */
    static String buildTermuxInstallScript(String filename, String url, boolean startServer) {
        String model = "$HOME/qwenfree-models/" + filename;
        StringBuilder sb = new StringBuilder();
        sb.append("mkdir -p \"$HOME/qwenfree-models\"\n");
        sb.append("command -v curl >/dev/null 2>&1 || pkg install -y curl >/dev/null 2>&1\n");
        sb.append("command -v llama-server >/dev/null 2>&1 || pkg install -y llama-cpp >/dev/null 2>&1 || echo \"NO_LLAMA_CPP\"\n");
        sb.append("if ! curl -fL --retry 2 -C - -o \"").append(model).append("\" \"").append(url).append("\"; then\n");
        sb.append("  echo \"QF_DL_FAILED\"\n");
        sb.append("  exit 1\n");
        sb.append("fi\n");
        sb.append("echo \"QF_DL_DONE\"\n");
        sb.append("if [ -f \"$HOME/.shortcuts/Start-QwenFree-Local.sh\" ]; then\n");
        sb.append("  cat > \"$HOME/.shortcuts/Start-QwenFree-Local.sh\" <<'QFSHORTCUT'\n");
        sb.append("#!/data/data/com.termux/files/usr/bin/bash\n");
        sb.append("termux-wake-lock 2>/dev/null || true\n");
        sb.append("exec llama-server -m \"").append(model).append("\" --host 127.0.0.1 --port 8080 -t 4 -fa 1\n");
        sb.append("QFSHORTCUT\n");
        sb.append("  chmod +x \"$HOME/.shortcuts/Start-QwenFree-Local.sh\"\n");
        sb.append("  echo \"QF_SHORTCUT_UPDATED\"\n");
        sb.append("fi\n");
        if (startServer) {
            sb.append("if command -v llama-server >/dev/null 2>&1; then\n");
            sb.append("  if command -v pgrep >/dev/null 2>&1 && pgrep -f \"llama-server\" >/dev/null 2>&1; then\n");
            sb.append("    echo \"QF_SERVER_ALREADY_RUNNING\"\n");
            sb.append("  else\n");
            sb.append("    nohup llama-server -m \"").append(model).append("\" --host 127.0.0.1 --port 8080 -t 4 -fa 1 >\"$HOME/qwenfree-models/server.log\" 2>&1 &\n");
            sb.append("    echo \"QF_SERVER_STARTED\"\n");
            sb.append("  fi\n");
            sb.append("else\n");
            sb.append("  echo \"NO_LLAMA_CPP\"\n");
            sb.append("fi\n");
        } else {
            sb.append("echo \"QF_SERVER_SKIPPED\"\n");
        }
        return sb.toString();
    }

    private static String newTermuxToken() {
        byte[] b = new byte[16];
        new SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder();
        for (byte x : b) sb.append(String.format(Locale.ROOT, "%02x", x & 0xff));
        return sb.toString();
    }

    private static String safeStr(String s) {
        return s == null ? "" : s;
    }

    private static String clip(String s, int max) {
        if (s == null) return "";
        return s.length() > max ? s.substring(0, max) + "…" : s;
    }

    private static String firstLine(String s) {
        if (s == null) return "";
        int i = s.indexOf('\n');
        String f = i >= 0 ? s.substring(0, i) : s;
        return f.length() > 120 ? f.substring(0, 120) : f;
    }

    private static String buildTermuxSummary(int exitCode, String stdout, String stderr, String errmsg) {
        if (stdout.contains("QF_DL_FAILED")) return "ダウンロードに失敗しました（通信環境・空き容量を確認してください）";
        if (exitCode != 0) {
            if (!errmsg.isEmpty()) return "Termux で実行できませんでした（" + firstLine(errmsg) + "）";
            return "Termux での実行に失敗しました（exit code " + exitCode + "）";
        }
        if (stdout.contains("QF_SERVER_STARTED")) return "モデル導入＆起動完了";
        if (stdout.contains("QF_SERVER_ALREADY_RUNNING")) return "モデル導入完了（llama-server は起動済み）";
        if (stdout.contains("NO_LLAMA_CPP")) return "DL完了（llama-server は未導入）";
        if (stdout.contains("QF_DL_DONE")) return "DL完了（モデルを ~/qwenfree-models に保存しました）";
        return "Termux の処理が完了しました";
    }

    /** TermuxResultReceiver から呼ばれる結果受け取り。トークン検証後 WebView の window.__qfTermuxResult へ返す */
    static void handleTermuxResult(Context context, Intent intent) {
        try {
            if (intent == null) return;
            String expected = sTermuxToken;
            String token = intent.getStringExtra(EXTRA_TERMUX_TOKEN);
            if (expected == null || token == null || !expected.equals(token)) return;
            sTermuxToken = null;
            Bundle result = intent.getBundleExtra(TERMUX_RESULT_EXTRA);
            int exitCode = -1;
            String stdout = "", stderr = "", errmsg = "";
            if (result != null) {
                if (result.containsKey("exitCode")) exitCode = result.getInt("exitCode", -1);
                stdout = safeStr(result.getString("stdout"));
                stderr = safeStr(result.getString("stderr"));
                errmsg = safeStr(result.getString("errmsg"));
            } else {
                Bundle all = intent.getExtras();
                if (all != null) {
                    if (all.containsKey("exitCode")) exitCode = all.getInt("exitCode", -1);
                    stdout = safeStr(all.getString("stdout"));
                    stderr = safeStr(all.getString("stderr"));
                    errmsg = safeStr(all.getString("errmsg"));
                }
            }
            String message = buildTermuxSummary(exitCode, stdout, stderr, errmsg);
            boolean ok = exitCode == 0 && !stdout.contains("QF_DL_FAILED");
            JSONObject o = new JSONObject();
            o.put("ok", ok);
            o.put("event", "result");
            o.put("exitCode", exitCode);
            o.put("stdout", clip(stdout, 4000));
            o.put("stderr", clip(stderr, 4000));
            o.put("errmsg", clip(errmsg, 400));
            o.put("message", message);
            final String json = o.toString();
            final MainActivity activity = sInstance != null ? sInstance.get() : null;
            if (activity != null) {
                activity.runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        if (activity.webView != null) {
                            activity.webView.evaluateJavascript(
                                    "window.__qfTermuxResult && window.__qfTermuxResult("
                                            + JSONObject.quote(json) + ")", null);
                        }
                    }
                });
            } else {
                try {
                    Toast.makeText(context, message, Toast.LENGTH_LONG).show();
                } catch (Exception ignored) {
                }
            }
        } catch (Exception ignored) {
        }
    }

    /** WebView から呼ばれる Termux 連携ブリッジ（window.QwenFreeTermux） */
    public class TermuxBridge {
        private String errorJson(String message) {
            try {
                JSONObject o = new JSONObject();
                o.put("ok", false);
                o.put("event", "rejected");
                o.put("message", message);
                return o.toString();
            } catch (Exception e) {
                return "{\"ok\":false,\"event\":\"rejected\",\"message\":\"error\"}";
            }
        }

        @JavascriptInterface
        public boolean isAvailable() {
            return isTermuxInstalled();
        }

        @JavascriptInterface
        public boolean hasPermission() {
            return hasTermuxPermission();
        }

        @JavascriptInterface
        public boolean isOnline() {
            Boolean online = queryOnline();
            return online != null && online.booleanValue();
        }

        @JavascriptInterface
        public String getStatus() {
            try {
                JSONObject o = new JSONObject();
                o.put("termuxInstalled", isTermuxInstalled());
                o.put("permissionGranted", hasTermuxPermission());
                Boolean online = queryOnline();
                if (online != null) o.put("online", online.booleanValue());
                o.put("bridge", true);
                return o.toString();
            } catch (Exception e) {
                return "{\"termuxInstalled\":false,\"permissionGranted\":false,\"bridge\":true}";
            }
        }

        @JavascriptInterface
        public void openAppPermissions() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                Uri.parse("package:" + getPackageName()));
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(intent);
                    } catch (Exception e) {
                        Toast.makeText(MainActivity.this, "アプリ設定を開けませんでした", Toast.LENGTH_SHORT).show();
                    }
                }
            });
        }

        @JavascriptInterface
        public void openTermux() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent intent = getPackageManager().getLaunchIntentForPackage(TERMUX_PACKAGE);
                        if (intent != null) {
                            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(intent);
                        } else {
                            Toast.makeText(MainActivity.this, "Termux が見つかりません", Toast.LENGTH_SHORT).show();
                        }
                    } catch (Exception e) {
                        Toast.makeText(MainActivity.this, "Termux を開けませんでした", Toast.LENGTH_SHORT).show();
                    }
                }
            });
        }

        @JavascriptInterface
        public String installModel(String repo, String quant, String filename, String url, boolean startServer) {
            String err = validateTermuxSpec(repo, quant, filename, url);
            if (err != null) return errorJson("安全チェックに失敗しました: " + err);
            if (!isTermuxInstalled()) return errorJson("Termux がインストールされていません。Termux を入れてください。");
            if (!hasTermuxPermission()) return errorJson("権限が必要です。「アプリ情報 → その他の権限 → Termux環境でコマンドを実行」を許可してください。");
            Boolean online = queryOnline();
            if (online != null && !online.booleanValue()) return errorJson("オフラインです。ネット接続を確認してください。");
            try {
                String token = newTermuxToken();
                sTermuxToken = token;
                Intent resultIntent = new Intent(MainActivity.this, TermuxResultReceiver.class);
                resultIntent.setAction(ACTION_TERMUX_RESULT);
                resultIntent.setPackage(getPackageName());
                resultIntent.putExtra(EXTRA_TERMUX_TOKEN, token);
                int flags = PendingIntent.FLAG_UPDATE_CURRENT;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) flags |= PendingIntent.FLAG_MUTABLE;
                PendingIntent pending = PendingIntent.getBroadcast(
                        MainActivity.this, TERMUX_RESULT_REQUEST_CODE, resultIntent, flags);

                String script = buildTermuxInstallScript(filename, url, startServer);
                Intent svc = new Intent();
                svc.setClassName(TERMUX_PACKAGE, TERMUX_RUN_COMMAND_SERVICE);
                svc.setAction(ACTION_RUN_COMMAND);
                svc.putExtra("com.termux.RUN_COMMAND_PATH", "/data/data/com.termux/files/usr/bin/sh");
                svc.putExtra("com.termux.RUN_COMMAND_ARGUMENTS", new String[]{"-c", script});
                svc.putExtra("com.termux.RUN_COMMAND_WORKDIR", "/data/data/com.termux/files/home");
                svc.putExtra("com.termux.RUN_COMMAND_BACKGROUND", true);
                svc.putExtra("com.termux.RUN_COMMAND_PENDING_INTENT", pending);
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        startForegroundService(svc);
                    } else {
                        startService(svc);
                    }
                } catch (IllegalStateException ise) {
                    try {
                        startService(svc);
                    } catch (Exception e2) {
                        sTermuxToken = null;
                        return errorJson("Termux をバックグラウンド起動できませんでした。アプリを開いたまま、もう一度お試しください。");
                    }
                }
                JSONObject ok = new JSONObject();
                ok.put("ok", true);
                ok.put("event", "started");
                ok.put("filename", filename);
                ok.put("message", "Termux でバックグラウンド導入を開始しました。完了するとここに結果が表示されます。");
                return ok.toString();
            } catch (SecurityException se) {
                sTermuxToken = null;
                return errorJson("Termux の実行権限がありません。「アプリ情報 → その他の権限 → Termux環境でコマンドを実行」を許可してください。");
            } catch (Exception e) {
                sTermuxToken = null;
                return errorJson("Termux を起動できませんでした（" + e.getClass().getSimpleName() + "）");
            }
        }
    }

    /* ================================================================
       v6.10.4-ndk: ネイティブ llama.cpp ブリッジ (window.QwenFreeNative)
       .so 未同梱の通常 APK でも LlamaNativeBridge.isAvailable() が false を返すだけで
       クラッシュしない。モデルはアプリ内 getFilesDir()/models/<filename> へ直接 DL する。
       ================================================================ */

    private File nativeModelsDir() {
        File d = new File(getFilesDir(), "models");
        if (!d.exists()) {
            //noinspection ResultOfMethodCallIgnored
            d.mkdirs();
        }
        return d;
    }

    private void emitNativeEvent(JSONObject o) {
        final String json = o.toString();
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (webView != null) {
                    webView.evaluateJavascript(
                            "window.__qfNativeEvent && window.__qfNativeEvent("
                                    + JSONObject.quote(json) + ")", null);
                }
            }
        });
    }

    private void emitNativeError(String scope, String message) {
        try {
            JSONObject o = new JSONObject();
            o.put("ok", false);
            o.put("event", "error");
            o.put("scope", scope);
            o.put("message", message);
            emitNativeEvent(o);
        } catch (Exception ignored) {
        }
    }

    private void emitNativeDownloadProgress(String filename, long written, long total) {
        try {
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("event", "download_progress");
            o.put("filename", filename);
            o.put("bytes", written);
            if (total > 0) {
                o.put("total", total);
                o.put("percent", Math.min(100, (int) (written * 100L / total)));
            }
            emitNativeEvent(o);
        } catch (Exception ignored) {
        }
    }

    /** ダウンロード・読み込みで使うファイル名の検証（.gguf のみ、パス区切り・.. を拒否） */
    static String validateNativeFilename(String filename) {
        if (filename == null || filename.length() == 0 || filename.length() > 160) {
            return "ファイル名が正しくありません";
        }
        if (filename.contains("..") || filename.contains("/") || filename.contains("\\")) {
            return "ファイル名が正しくありません";
        }
        if (!RE_NATIVE_FILENAME.matcher(filename).matches()) {
            return "ファイル名が正しくありません（.gguf のみ）";
        }
        return null;
    }

    /** ダウンロード URL の検証（https://huggingface.co/ 配下のみ） */
    static String validateNativeUrl(String url) {
        if (url == null || url.length() == 0) return "URL がありません";
        if (url.length() > 400) return "URL が長すぎます";
        if (!url.startsWith("https://huggingface.co/")) {
            return "Hugging Face の https URL のみ許可されています";
        }
        if (!RE_NATIVE_URL.matcher(url).matches()) {
            return "URL に使えない文字が含まれています";
        }
        String path = url.substring("https://huggingface.co/".length());
        if (path.contains("..") || path.contains("//")) return "URL が正しくありません";
        return null;
    }

    /** WebView から呼ばれるネイティブ llama.cpp ブリッジ（window.QwenFreeNative） */
    public class NativeBridge {
        private String jsonError(String message) {
            try {
                JSONObject o = new JSONObject();
                o.put("ok", false);
                o.put("event", "rejected");
                o.put("message", message);
                return o.toString();
            } catch (Exception e) {
                return "{\"ok\":false,\"event\":\"rejected\",\"message\":\"error\"}";
            }
        }

        @JavascriptInterface
        public boolean isAvailable() {
            return LlamaNativeBridge.isAvailable();
        }

        @JavascriptInterface
        public String getStatus() {
            try {
                JSONObject o = new JSONObject();
                o.put("ok", true);
                o.put("available", LlamaNativeBridge.isAvailable());
                synchronized (nativeStateLock) {
                    o.put("loaded", nativeModelHandle != 0L);
                    o.put("model", nativeModelName);
                }
                o.put("loading", nativeLoading);
                o.put("generating", nativeGenerating);
                o.put("downloading", nativeDownloading.get());
                return o.toString();
            } catch (Exception e) {
                return jsonError("状態を取得できませんでした");
            }
        }

        /**
         * Hugging Face の https URL からアプリ内 models/<filename> へ直接ダウンロードする。
         * 途中まで落ちていた .part ファイルがあれば Range でレジュームする。
         * 進捗・完了・失敗は window.__qfNativeEvent(json) に通知する。
         */
        @JavascriptInterface
        public String downloadModel(final String filename, final String url) {
            String ferr = validateNativeFilename(filename);
            if (ferr != null) return jsonError(ferr);
            String uerr = validateNativeUrl(url);
            if (uerr != null) return jsonError(uerr);
            Boolean online = queryOnline();
            if (online != null && !online.booleanValue()) {
                return jsonError("オフラインです。ネット接続を確認してください。");
            }
            final File dir = nativeModelsDir();
            final File target = new File(dir, filename);
            final File part = new File(dir, filename + ".part");
            if (target.exists() && target.length() > 0) {
                try {
                    JSONObject done = new JSONObject();
                    done.put("ok", true);
                    done.put("event", "download_done");
                    done.put("filename", filename);
                    done.put("bytes", target.length());
                    done.put("cached", true);
                    return done.toString();
                } catch (Exception ignored) {
                }
            }
            if (!nativeDownloading.compareAndSet(false, true)) {
                return jsonError("別のモデルをダウンロード中です。完了してからお試しください。");
            }
            try {
                JSONObject started = new JSONObject();
                started.put("ok", true);
                started.put("event", "download_started");
                started.put("filename", filename);
                emitNativeEvent(started);
            } catch (Exception ignored) {
            }
            new Thread(new Runnable() {
                @Override
                public void run() {
                    HttpURLConnection conn = null;
                    try {
                        long existing = part.exists() ? part.length() : 0L;
                        URL u = new URL(url);
                        conn = (HttpURLConnection) u.openConnection();
                        conn.setConnectTimeout(20000);
                        conn.setReadTimeout(30000);
                        conn.setInstanceFollowRedirects(true);
                        conn.setRequestProperty("User-Agent", "QwenFree-Local/6.10.3");
                        if (existing > 0) conn.setRequestProperty("Range", "bytes=" + existing + "-");
                        int code = conn.getResponseCode();
                        if (code == 416) {
                            // レジューム位置がファイル末尾を超えた・一致した場合は先頭から取り直す
                            conn.disconnect();
                            if (part.exists()) part.delete();
                            existing = 0;
                            conn = (HttpURLConnection) u.openConnection();
                            conn.setConnectTimeout(20000);
                            conn.setReadTimeout(30000);
                            conn.setInstanceFollowRedirects(true);
                            conn.setRequestProperty("User-Agent", "QwenFree-Local/6.10.3");
                            code = conn.getResponseCode();
                        }
                        if (code != HttpURLConnection.HTTP_OK && code != HttpURLConnection.HTTP_PARTIAL) {
                            throw new IOException("HTTP " + code);
                        }
                        boolean append = (code == HttpURLConnection.HTTP_PARTIAL) && existing > 0;
                        if (!append) existing = 0;
                        long contentLength = conn.getContentLengthLong();
                        long total = -1L;
                        if (contentLength >= 0) total = append ? existing + contentLength : contentLength;
                        InputStream in = new BufferedInputStream(conn.getInputStream());
                        FileOutputStream out = new FileOutputStream(part, append);
                        try {
                            byte[] buf = new byte[64 * 1024];
                            long written = existing;
                            long lastEmit = 0L;
                            int n;
                            while ((n = in.read(buf)) > 0) {
                                out.write(buf, 0, n);
                                written += n;
                                long now = SystemClock.elapsedRealtime();
                                if (now - lastEmit >= NATIVE_PROGRESS_INTERVAL_MS) {
                                    lastEmit = now;
                                    emitNativeDownloadProgress(filename, written, total);
                                }
                            }
                            out.flush();
                        } finally {
                            try { in.close(); } catch (Exception ignored) {
                            }
                            try { out.close(); } catch (Exception ignored) {
                            }
                        }
                        if (total > 0 && part.length() < total) {
                            throw new IOException("ダウンロードが途中で終了しました");
                        }
                        if (target.exists() && !target.delete()) {
                            throw new IOException("既存ファイルを置き換えられませんでした");
                        }
                        if (!part.renameTo(target)) {
                            throw new IOException("保存ファイル名を変更できませんでした");
                        }
                        JSONObject done = new JSONObject();
                        done.put("ok", true);
                        done.put("event", "download_done");
                        done.put("filename", filename);
                        done.put("bytes", target.length());
                        emitNativeEvent(done);
                    } catch (Exception e) {
                        String detail = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                        emitNativeError("download", "ダウンロードに失敗しました（" + detail + "）");
                    } finally {
                        if (conn != null) {
                            try { conn.disconnect(); } catch (Exception ignored) {
                            }
                        }
                        nativeDownloading.set(false);
                    }
                }
            }, "QwenFreeNativeDownload").start();
            try {
                JSONObject queued = new JSONObject();
                queued.put("ok", true);
                queued.put("event", "download_queued");
                queued.put("filename", filename);
                return queued.toString();
            } catch (Exception e) {
                return jsonError("ダウンロードを開始できませんでした");
            }
        }

        /** アプリ内 models/ の .gguf 一覧（名前・サイズ・更新時刻）を JSON で返す */
        @JavascriptInterface
        public String listModels() {
            try {
                File dir = nativeModelsDir();
                File[] files = dir.listFiles();
                JSONArray arr = new JSONArray();
                if (files != null) {
                    Arrays.sort(files, new Comparator<File>() {
                        @Override
                        public int compare(File a, File b) {
                            return a.getName().compareToIgnoreCase(b.getName());
                        }
                    });
                    int count = 0;
                    for (File f : files) {
                        if (f == null || !f.isFile()) continue;
                        String n = f.getName();
                        if (!n.toLowerCase(Locale.ROOT).endsWith(".gguf")) continue;
                        if (count >= 200) break;
                        JSONObject m = new JSONObject();
                        m.put("name", n);
                        m.put("size", f.length());
                        m.put("modified", f.lastModified());
                        arr.put(m);
                        count++;
                    }
                }
                JSONObject o = new JSONObject();
                o.put("ok", true);
                o.put("models", arr);
                return o.toString();
            } catch (Exception e) {
                return jsonError("モデル一覧を取得できませんでした");
            }
        }

        /** models/<filename> をネイティブエンジンに読み込む（バックグラウンド実行、結果はイベント通知） */
        @JavascriptInterface
        public String loadModel(final String filename, int nCtx) {
            if (!LlamaNativeBridge.isAvailable()) {
                return jsonError("ネイティブエンジンが入っていない APK です（.so 未同梱）。");
            }
            String ferr = validateNativeFilename(filename);
            if (ferr != null) return jsonError(ferr);
            final File dir = nativeModelsDir();
            final File resolved;
            try {
                resolved = new File(dir, filename).getCanonicalFile();
                String dirPath = dir.getCanonicalPath();
                if (!resolved.getPath().startsWith(dirPath + File.separator)) {
                    return jsonError("ファイルの場所が正しくありません");
                }
            } catch (Exception e) {
                return jsonError("ファイルを確認できませんでした");
            }
            if (!resolved.isFile() || resolved.length() <= 0) {
                return jsonError("モデルファイルが見つかりません。先にダウンロードしてください。");
            }
            if (nativeGenerating) {
                return jsonError("生成中はモデルを切り替えられません。停止してからお試しください。");
            }
            if (nativeLoading) {
                return jsonError("すでにモデルを読み込み中です");
            }
            int ctx = nCtx <= 0 ? 2048 : nCtx;
            if (ctx < 512) ctx = 512;
            if (ctx > NATIVE_MAX_CTX) ctx = NATIVE_MAX_CTX;
            final int useCtx = ctx;
            final long oldHandle;
            synchronized (nativeStateLock) {
                oldHandle = nativeModelHandle;
                nativeModelHandle = 0L;
                nativeModelName = "";
            }
            nativeLoading = true;
            try {
                JSONObject loading = new JSONObject();
                loading.put("ok", true);
                loading.put("event", "model_loading");
                loading.put("filename", filename);
                loading.put("nCtx", useCtx);
                emitNativeEvent(loading);
            } catch (Exception ignored) {
            }
            final int threads = Math.max(1, Math.min(4, Runtime.getRuntime().availableProcessors()));
            new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (oldHandle != 0L) LlamaNativeBridge.unloadModel(oldHandle);
                        long h = LlamaNativeBridge.loadModel(resolved.getAbsolutePath(), useCtx, threads);
                        synchronized (nativeStateLock) {
                            nativeModelHandle = h;
                            nativeModelName = h != 0L ? filename : "";
                        }
                        if (h == 0L) {
                            emitNativeError("model", "モデルを読み込めませんでした"
                                    + (LlamaNativeBridge.getLastError().isEmpty() ? "" : "（" + LlamaNativeBridge.getLastError() + "）"));
                            return;
                        }
                        JSONObject loaded = new JSONObject();
                        loaded.put("ok", true);
                        loaded.put("event", "model_loaded");
                        loaded.put("filename", filename);
                        loaded.put("nCtx", useCtx);
                        loaded.put("threads", threads);
                        emitNativeEvent(loaded);
                    } catch (Throwable t) {
                        emitNativeError("model", "モデルの読み込みに失敗しました（" + t.getClass().getSimpleName() + "）");
                    } finally {
                        nativeLoading = false;
                    }
                }
            }, "QwenFreeNativeLoad").start();
            try {
                JSONObject queued = new JSONObject();
                queued.put("ok", true);
                queued.put("event", "model_load_queued");
                queued.put("filename", filename);
                return queued.toString();
            } catch (Exception e) {
                return jsonError("読み込みを開始できませんでした");
            }
        }

        @JavascriptInterface
        public String unloadModel() {
            if (!LlamaNativeBridge.isAvailable()) {
                return jsonError("ネイティブエンジンが入っていない APK です（.so 未同梱）。");
            }
            if (nativeLoading) return jsonError("読み込み中はアンロードできません");
            nativeStopRequested = true;
            LlamaNativeBridge.requestStop();
            final long h;
            synchronized (nativeStateLock) {
                h = nativeModelHandle;
                nativeModelHandle = 0L;
                nativeModelName = "";
            }
            if (h == 0L) {
                try {
                    JSONObject o = new JSONObject();
                    o.put("ok", true);
                    o.put("event", "model_unloaded");
                    o.put("model", "");
                    return o.toString();
                } catch (Exception e) {
                    return jsonError("アンロードできませんでした");
                }
            }
            new Thread(new Runnable() {
                @Override
                public void run() {
                    LlamaNativeBridge.unloadModel(h);
                    try {
                        JSONObject o = new JSONObject();
                        o.put("ok", true);
                        o.put("event", "model_unloaded");
                        o.put("model", "");
                        emitNativeEvent(o);
                    } catch (Exception ignored) {
                    }
                }
            }, "QwenFreeNativeUnload").start();
            try {
                JSONObject queued = new JSONObject();
                queued.put("ok", true);
                queued.put("event", "model_unload_queued");
                return queued.toString();
            } catch (Exception e) {
                return jsonError("アンロードを開始できませんでした");
            }
        }

        /** 読み込み済みモデルでプロンプトを生成する（トークンごとに token イベントを送る） */
        @JavascriptInterface
        public String generate(String prompt, int maxTokens, float temperature, float topP) {
            if (!LlamaNativeBridge.isAvailable()) {
                return jsonError("ネイティブエンジンが入っていない APK です（.so 未同梱）。");
            }
            final long handle;
            synchronized (nativeStateLock) {
                handle = nativeModelHandle;
            }
            if (handle == 0L) return jsonError("モデルが読み込まれていません");
            if (nativeLoading) return jsonError("モデルを読み込み中です");
            if (nativeGenerating) return jsonError("すでに生成中です");
            if (prompt == null || prompt.length() == 0) return jsonError("プロンプトが空です");
            final String usePrompt = prompt.length() > NATIVE_MAX_PROMPT_CHARS
                    ? prompt.substring(0, NATIVE_MAX_PROMPT_CHARS) : prompt;
            int mt = maxTokens <= 0 ? 256 : maxTokens;
            if (mt > NATIVE_MAX_TOKENS) mt = NATIVE_MAX_TOKENS;
            final int useMaxTokens = mt;
            float temp = Float.isNaN(temperature) ? 0.7f : Math.max(0.0f, Math.min(2.0f, temperature));
            float tp = Float.isNaN(topP) ? 0.9f : Math.max(0.05f, Math.min(1.0f, topP));
            final float useTemp = temp;
            final float useTopP = tp;
            nativeGenerating = true;
            nativeStopRequested = false;
            final long startMs = SystemClock.elapsedRealtime();
            try {
                JSONObject started = new JSONObject();
                started.put("ok", true);
                started.put("event", "gen_start");
                emitNativeEvent(started);
            } catch (Exception ignored) {
            }
            new Thread(new Runnable() {
                @Override
                public void run() {
                    String error = null;
                    String result = null;
                    try {
                        result = LlamaNativeBridge.generate(handle, usePrompt, useMaxTokens,
                                useTemp, useTopP, new LlamaNativeBridge.TokenCallback() {
                                    @Override
                                    public void onToken(String piece) {
                                        if (piece == null || piece.length() == 0) return;
                                        try {
                                            JSONObject o = new JSONObject();
                                            o.put("ok", true);
                                            o.put("event", "token");
                                            o.put("text", piece);
                                            emitNativeEvent(o);
                                        } catch (Exception ignored) {
                                        }
                                    }
                                });
                        if (result == null) {
                            error = LlamaNativeBridge.getLastError();
                            if (error == null || error.isEmpty()) error = "unknown error";
                        }
                    } catch (Throwable t) {
                        error = t.getClass().getSimpleName()
                                + (t.getMessage() != null ? ": " + t.getMessage() : "");
                    } finally {
                        nativeGenerating = false;
                        final boolean stopped = nativeStopRequested;
                        nativeStopRequested = false;
                        if (error != null) {
                            emitNativeError("generate", "生成に失敗しました（" + error + "）");
                        } else {
                            try {
                                String text = result == null ? "" : result;
                                JSONObject done = new JSONObject();
                                done.put("ok", true);
                                done.put("event", "gen_done");
                                done.put("text", text);
                                done.put("chars", text.length());
                                done.put("stopped", stopped);
                                done.put("elapsedMs", SystemClock.elapsedRealtime() - startMs);
                                emitNativeEvent(done);
                            } catch (Exception ignored) {
                            }
                        }
                    }
                }
            }, "QwenFreeNativeGenerate").start();
            try {
                JSONObject queued = new JSONObject();
                queued.put("ok", true);
                queued.put("event", "gen_queued");
                return queued.toString();
            } catch (Exception e) {
                return jsonError("生成を開始できませんでした");
            }
        }

        @JavascriptInterface
        public String stop() {
            if (!LlamaNativeBridge.isAvailable()) {
                return jsonError("ネイティブエンジンが入っていない APK です（.so 未同梱）。");
            }
            nativeStopRequested = true;
            LlamaNativeBridge.requestStop();
            try {
                JSONObject o = new JSONObject();
                o.put("ok", true);
                o.put("event", "stop_requested");
                return o.toString();
            } catch (Exception e) {
                return jsonError("停止要求を送れませんでした");
            }
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) webView.saveState(outState);
    }

    @Override
    protected void onPause() {
        if (webView != null) webView.onPause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onDestroy() {
        MainActivity cur = sInstance != null ? sInstance.get() : null;
        if (cur == this) sInstance = null;
        /* v6.10.4-ndk: 読み込み済みのネイティブモデルを片付ける */
        nativeStopRequested = true;
        nativeGenerating = false;
        LlamaNativeBridge.requestStop();
        final long nativeHandleToFree;
        synchronized (nativeStateLock) {
            nativeHandleToFree = nativeModelHandle;
            nativeModelHandle = 0L;
            nativeModelName = "";
        }
        if (nativeHandleToFree != 0L) {
            LlamaNativeBridge.unloadModel(nativeHandleToFree);
        }
        if (tts != null) {
            tts.stop();
            tts.shutdown();
            tts = null;
        }
        stopService(new Intent(this, GenerationService.class));
        if (webView != null) {
            webView.stopLoading();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
