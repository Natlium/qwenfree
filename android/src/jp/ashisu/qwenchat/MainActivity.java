package jp.ashisu.qwenchat;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.os.SystemClock;
import android.view.View;
import android.view.WindowInsets;
import android.graphics.Insets;
import android.view.Window;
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
import java.util.Set;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import java.util.Locale;
import android.widget.Toast;
import android.widget.FrameLayout;

public class MainActivity extends Activity {
    /* v6.0: Web 版（Cloudflare Worker room-chat）をそのまま開く。
       正規の HTTPS オリジンなので file:// の特権は要らない。 */
    private static final String HOME_URL = "https://room-chat.natlium0000.workers.dev/";
    private static final String HOME_HOST = "room-chat.natlium0000.workers.dev";
    private WebView webView;
    private ValueCallback<Uri[]> filePathCallback;
    private static final int FILE_CHOOSER_REQUEST = 1001;
    private static final int VOICE_REQUEST = 1002;
    private TextToSpeech tts;
    private boolean ttsReady = false;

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
        // v6.0: 画面は HTTPS の room-chat なので、file:// 由来の特権は一切与えない
        //       （ローカルの HTML を開いたときの CORS 迂回もできなくなる）
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        // v6.5: HTTPS 以外（http の画像・スクリプト等）は一切読み込まない
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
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
     * v6.5: https のみ。http・file・data・blob などのスキームは WebView に渡さない
     * （平文通信の混入と、ローカル文書の特権的な読み込みを防ぐ）。
     */
    private boolean isInAppUrl(String url) {
        if (url == null) return false;
        try {
            Uri uri = Uri.parse(url);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            return "https".equalsIgnoreCase(scheme) && host != null && HOME_HOST.equalsIgnoreCase(host);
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
            if (t.isEmpty()) t = "QwenFree";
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
