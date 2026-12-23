// QwenFree ~Local: llama.cpp ネイティブ JNI ラッパー（Android arm64-v8a 用）
//
// 対象: llama.cpp b13638 (commit cbe12fcefd4a7380bc3fafce8b91f6309e0f79f4)
//   - 新しい拡張バッチ API: llama_batch_ext_init / llama_batch_ext_add_token /
//     llama_batch_ext_set_pos / llama_batch_ext_set_output_logits / llama_process(LLAMA_PROCESS_TYPE_DECODE)
//   - llama_model_load_from_file / llama_init_from_model / llama_model_get_vocab / llama_tokenize
//   - llama_token_to_piece / llama_vocab_is_eog / llama_sampler_chain_init ほか
//
// Java 側: jp.ashisu.qwenfreelocal.LlamaNativeBridge
//   nativeIsBuilt / nativeLoadModel / nativeUnloadModel / nativeGenerate /
//   nativeRequestStop / nativeGetLastError
//
// 注意: この環境には Android NDK が無いため、実 .so のリンクは GitHub Actions 側で行う。
//       ここでは b13638 の include/llama.h と examples/simple/simple.cpp に照合して書いている。

#include <jni.h>
#include <android/log.h>
#include <llama.h>

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <exception>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#define QF_LOG_TAG "QwenFreeLlama"
#define QF_LOGI(...) __android_log_print(ANDROID_LOG_INFO, QF_LOG_TAG, __VA_ARGS__)
#define QF_LOGE(...) __android_log_print(ANDROID_LOG_ERROR, QF_LOG_TAG, __VA_ARGS__)

namespace {

struct Engine {
    llama_model * model = nullptr;
    llama_context * ctx = nullptr;
    const llama_vocab * vocab = nullptr;
    uint32_t n_ctx = 0;

    ~Engine() {
        if (ctx != nullptr) {
            llama_free(ctx);
            ctx = nullptr;
        }
        if (model != nullptr) {
            llama_model_free(model);
            model = nullptr;
        }
    }
};

std::mutex g_engine_mu;
std::unordered_map<jlong, std::shared_ptr<Engine>> g_engines;
jlong g_next_handle = 1;

std::mutex g_generate_mu;          // 同時に 1 本だけ生成する
std::atomic<bool> g_stop{false};   // nativeRequestStop() で立てる停止フラグ

std::mutex g_error_mu;
std::string g_last_error;

std::once_flag g_backend_once;

void clear_error() {
    std::lock_guard<std::mutex> lk(g_error_mu);
    g_last_error.clear();
}

void set_error(const std::string & msg) {
    std::lock_guard<std::mutex> lk(g_error_mu);
    g_last_error = msg;
}

bool abort_callback(void * /*data*/) {
    return g_stop.load(std::memory_order_relaxed);
}

/* ---------------- UTF-8 / UTF-16 変換（JNI の Modified UTF-8 を避ける） ---------------- */

std::string jstring_to_utf8(JNIEnv * env, jstring jstr) {
    if (jstr == nullptr) return std::string();
    const jsize len = env->GetStringLength(jstr);
    const jchar * chars = env->GetStringChars(jstr, nullptr);
    if (chars == nullptr) return std::string();

    std::string out;
    out.reserve(static_cast<size_t>(len) * 3 + 1);
    for (jsize i = 0; i < len; ++i) {
        uint32_t cp = chars[i];
        if (cp >= 0xD800u && cp <= 0xDBFFu && i + 1 < len) {
            uint32_t low = chars[i + 1];
            if (low >= 0xDC00u && low <= 0xDFFFu) {
                cp = 0x10000u + ((cp - 0xD800u) << 10) + (low - 0xDC00u);
                ++i;
            }
        }
        if (cp < 0x80u) {
            out.push_back(static_cast<char>(cp));
        } else if (cp < 0x800u) {
            out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
            out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
        } else if (cp < 0x10000u) {
            out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
            out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
            out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
        } else if (cp <= 0x10FFFFu) {
            out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
            out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
            out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
            out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
        } else {
            out.push_back(static_cast<char>(0xEF));
            out.push_back(static_cast<char>(0xBF));
            out.push_back(static_cast<char>(0xBD));
        }
    }
    env->ReleaseStringChars(jstr, chars);
    return out;
}

std::u16string utf8_to_utf16(const std::string & s) {
    std::u16string out;
    out.reserve(s.size());
    size_t i = 0;
    while (i < s.size()) {
        unsigned char c = static_cast<unsigned char>(s[i]);
        uint32_t cp = 0;
        size_t extra = 0;
        if (c < 0x80u) {
            cp = c;
            extra = 0;
        } else if ((c & 0xE0u) == 0xC0u) {
            cp = c & 0x1Fu;
            extra = 1;
        } else if ((c & 0xF0u) == 0xE0u) {
            cp = c & 0x0Fu;
            extra = 2;
        } else if ((c & 0xF8u) == 0xF0u) {
            cp = c & 0x07u;
            extra = 3;
        } else {
            out.push_back(static_cast<char16_t>(0xFFFD));
            ++i;
            continue;
        }
        if (i + extra >= s.size()) {
            out.push_back(static_cast<char16_t>(0xFFFD));
            ++i;
            continue;
        }
        bool ok = true;
        for (size_t k = 1; k <= extra; ++k) {
            unsigned char cc = static_cast<unsigned char>(s[i + k]);
            if ((cc & 0xC0u) != 0x80u) {
                ok = false;
                break;
            }
            cp = (cp << 6) | (cc & 0x3Fu);
        }
        if (!ok) {
            out.push_back(static_cast<char16_t>(0xFFFD));
            ++i;
            continue;
        }
        i += extra + 1;
        if (cp <= 0xFFFFu) {
            if (cp >= 0xD800u && cp <= 0xDFFFu) {
                out.push_back(static_cast<char16_t>(0xFFFD));
            } else {
                out.push_back(static_cast<char16_t>(cp));
            }
        } else if (cp <= 0x10FFFFu) {
            cp -= 0x10000u;
            out.push_back(static_cast<char16_t>(0xD800u | (cp >> 10)));
            out.push_back(static_cast<char16_t>(0xDC00u | (cp & 0x3FFu)));
        } else {
            out.push_back(static_cast<char16_t>(0xFFFD));
        }
    }
    return out;
}

jstring utf8_to_jstring(JNIEnv * env, const std::string & s) {
    std::u16string u = utf8_to_utf16(s);
    if (u.empty()) {
        jchar dummy = 0;
        return env->NewString(&dummy, 0);
    }
    return env->NewString(reinterpret_cast<const jchar *>(u.data()), static_cast<jsize>(u.size()));
}

/*
 * トークン境界で UTF-8 のマルチバイト文字が割れていない「完全な先頭部分」のバイト数を返す。
 * 日本語（3 バイト）や絵文字（4 バイト）がトークン 2 個に分かれても文字化けしないように、
 * 未完成の末尾シーケンスは pending バッファに残す。
 */
size_t utf8_complete_prefix_len(const std::string & s) {
    size_t i = 0;
    size_t last_ok = 0;
    while (i < s.size()) {
        unsigned char c = static_cast<unsigned char>(s[i]);
        size_t need = 0;
        if (c < 0x80u) {
            need = 1;
        } else if ((c & 0xE0u) == 0xC0u) {
            need = 2;
        } else if ((c & 0xF0u) == 0xE0u) {
            need = 3;
        } else if ((c & 0xF8u) == 0xF0u) {
            need = 4;
        } else {
            // 不正な先頭バイト。そのまま 1 バイト進めて無限ループを避ける。
            i += 1;
            last_ok = i;
            continue;
        }
        if (i + need > s.size()) {
            break; // 末尾の未完成シーケンスは保留
        }
        bool ok = true;
        for (size_t k = 1; k < need; ++k) {
            if ((static_cast<unsigned char>(s[i + k]) & 0xC0u) != 0x80u) {
                ok = false;
                break;
            }
        }
        if (!ok) {
            i += 1;
            last_ok = i;
            continue;
        }
        i += need;
        last_ok = i;
    }
    return last_ok;
}

bool call_on_token(JNIEnv * env, jobject callback, jmethodID mid, const std::string & piece) {
    if (piece.empty()) return true;
    jstring jp = utf8_to_jstring(env, piece);
    if (jp == nullptr) {
        return false;
    }
    env->CallVoidMethod(callback, mid, jp);
    env->DeleteLocalRef(jp);
    if (env->ExceptionCheck()) {
        env->ExceptionClear();
        set_error("token callback threw an exception");
        return false;
    }
    return true;
}

/* ---------------- JNI 関数 ---------------- */

} // namespace

extern "C" {

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM * /*vm*/, void * /*reserved*/) {
    // ライブラリ読み込み時にバックエンドを初期化しておく（重い処理ではない）
    std::call_once(g_backend_once, []() { llama_backend_init(); });
    return JNI_VERSION_1_6;
}

JNIEXPORT jboolean JNICALL
Java_jp_ashisu_qwenfreelocal_LlamaNativeBridge_nativeIsBuilt(JNIEnv * /*env*/, jclass /*clazz*/) {
    return JNI_TRUE;
}

JNIEXPORT jlong JNICALL
Java_jp_ashisu_qwenfreelocal_LlamaNativeBridge_nativeLoadModel(
        JNIEnv * env, jclass /*clazz*/, jstring jpath, jint jnctx, jint jnthreads) {
    try {
    clear_error();
    std::string path = jstring_to_utf8(env, jpath);
    if (path.empty()) {
        set_error("model path is empty");
        return 0;
    }

    std::call_once(g_backend_once, []() { llama_backend_init(); });

    llama_model_params model_params = llama_model_default_params();
    model_params.n_gpu_layers = 0; // Android では CPU のみ

    llama_model * model = llama_model_load_from_file(path.c_str(), model_params);
    if (model == nullptr) {
        set_error("failed to load model (file not found or unsupported format): " + path);
        return 0;
    }

    uint32_t ctx_size = (jnctx > 0) ? static_cast<uint32_t>(jnctx) : 2048u;
    if (ctx_size < 512u) ctx_size = 512u;
    if (ctx_size > 32768u) ctx_size = 32768u;

    int threads = (jnthreads > 0) ? static_cast<int>(jnthreads) : 4;
    if (threads > 16) threads = 16;

    llama_context_params ctx_params = llama_context_default_params();
    ctx_params.n_ctx = ctx_size;
    ctx_params.n_batch = std::min<uint32_t>(ctx_size, 2048u);
    ctx_params.n_ubatch = std::min<uint32_t>(ctx_params.n_ubatch > 0 ? ctx_params.n_ubatch : 512u,
                                              ctx_params.n_batch);
    ctx_params.n_threads = threads;
    ctx_params.n_threads_batch = threads;
    ctx_params.no_perf = true;
    ctx_params.abort_callback = abort_callback;
    ctx_params.abort_callback_data = nullptr;

    llama_context * ctx = llama_init_from_model(model, ctx_params);
    if (ctx == nullptr) {
        llama_model_free(model);
        set_error("failed to create llama context (out of memory?)");
        return 0;
    }

    std::shared_ptr<Engine> eng = std::make_shared<Engine>();
    eng->model = model;
    eng->ctx = ctx;
    eng->vocab = llama_model_get_vocab(model);
    eng->n_ctx = llama_n_ctx(ctx);
    if (eng->vocab == nullptr) {
        set_error("failed to get model vocabulary");
        return 0;
    }

    jlong handle = 0;
    {
        std::lock_guard<std::mutex> lk(g_engine_mu);
        handle = g_next_handle++;
        if (g_next_handle <= 0) g_next_handle = 1;
        g_engines[handle] = eng;
    }
    QF_LOGI("model loaded handle=%lld n_ctx=%u threads=%d",
            static_cast<long long>(handle), static_cast<unsigned>(eng->n_ctx), threads);
    return handle;
    } catch (const std::exception & e) {
        set_error(std::string("native exception (load): ") + e.what());
        return 0;
    } catch (...) {
        set_error("unknown native exception (load)");
        return 0;
    }
}

JNIEXPORT void JNICALL
Java_jp_ashisu_qwenfreelocal_LlamaNativeBridge_nativeUnloadModel(
        JNIEnv * /*env*/, jclass /*clazz*/, jlong handle) {
    std::shared_ptr<Engine> keep;
    {
        std::lock_guard<std::mutex> lk(g_engine_mu);
        auto it = g_engines.find(handle);
        if (it != g_engines.end()) {
            keep = it->second; // 生成中のスレッドが shared_ptr を持っていれば破棄はそちらへ委ねる
            g_engines.erase(it);
        }
    }
    // keep がここで解放される。生成中でなければこの場で llama_free / llama_model_free が走る。
}

JNIEXPORT void JNICALL
Java_jp_ashisu_qwenfreelocal_LlamaNativeBridge_nativeRequestStop(
        JNIEnv * /*env*/, jclass /*clazz*/) {
    g_stop.store(true, std::memory_order_relaxed);
}

JNIEXPORT jstring JNICALL
Java_jp_ashisu_qwenfreelocal_LlamaNativeBridge_nativeGetLastError(
        JNIEnv * env, jclass /*clazz*/) {
    std::string err;
    {
        std::lock_guard<std::mutex> lk(g_error_mu);
        err = g_last_error;
    }
    return utf8_to_jstring(env, err);
}

JNIEXPORT jstring JNICALL
Java_jp_ashisu_qwenfreelocal_LlamaNativeBridge_nativeGenerate(
        JNIEnv * env, jclass /*clazz*/, jlong handle, jstring jprompt,
        jint jmax_tokens, jfloat jtemperature, jfloat jtop_p, jobject callback) {
    try {
    clear_error();

    std::shared_ptr<Engine> eng;
    {
        std::lock_guard<std::mutex> lk(g_engine_mu);
        auto it = g_engines.find(handle);
        if (it != g_engines.end()) eng = it->second;
    }
    if (!eng) {
        set_error("model handle not found");
        return nullptr;
    }

    // 同時生成を拒否する
    std::unique_lock<std::mutex> gen_lock(g_generate_mu, std::try_to_lock);
    if (!gen_lock.owns_lock()) {
        set_error("generation already running");
        return nullptr;
    }

    if (callback == nullptr) {
        set_error("token callback is null");
        return nullptr;
    }
    jclass cb_cls = env->GetObjectClass(callback);
    if (cb_cls == nullptr) {
        set_error("failed to get callback class");
        return nullptr;
    }
    jmethodID cb_mid = env->GetMethodID(cb_cls, "onToken", "(Ljava/lang/String;)V");
    env->DeleteLocalRef(cb_cls);
    if (cb_mid == nullptr) {
        env->ExceptionClear();
        set_error("callback method onToken(String) not found");
        return nullptr;
    }

    std::string prompt = jstring_to_utf8(env, jprompt);
    if (prompt.empty()) {
        set_error("prompt is empty");
        return nullptr;
    }

    const llama_vocab * vocab = eng->vocab;

    // トークナイズ（add_special=true, parse_special=true: プロンプト内のチャットテンプレート特殊トークンも扱う）
    const int32_t n_prompt_need = -llama_tokenize(
            vocab, prompt.data(), static_cast<int32_t>(prompt.size()), nullptr, 0, true, true);
    if (n_prompt_need <= 0) {
        set_error("failed to tokenize prompt");
        return nullptr;
    }
    std::vector<llama_token> prompt_tokens(static_cast<size_t>(n_prompt_need));
    int32_t n_prompt = llama_tokenize(
            vocab, prompt.data(), static_cast<int32_t>(prompt.size()),
            prompt_tokens.data(), static_cast<int32_t>(prompt_tokens.size()), true, true);
    if (n_prompt < 0) {
        set_error("failed to tokenize prompt");
        return nullptr;
    }
    prompt_tokens.resize(static_cast<size_t>(n_prompt));

    const int n_ctx = static_cast<int>(eng->n_ctx);
    const int n_batch = static_cast<int>(llama_n_batch(eng->ctx));

    int max_tokens = (jmax_tokens > 0) ? static_cast<int>(jmax_tokens) : 256;
    if (max_tokens > n_ctx) max_tokens = n_ctx;
    if (static_cast<int>(prompt_tokens.size()) >= n_ctx) {
        set_error("prompt is longer than context (" + std::to_string(prompt_tokens.size()) + " >= " + std::to_string(n_ctx) + ")");
        return nullptr;
    }
    const int remaining_ctx = n_ctx - static_cast<int>(prompt_tokens.size());
    if (max_tokens > remaining_ctx) max_tokens = remaining_ctx;
    if (max_tokens <= 0) {
        set_error("no room left in context");
        return nullptr;
    }

    float temperature = jtemperature;
    if (!(temperature >= 0.0f)) temperature = 0.0f; // NaN も 0 扱い
    if (temperature > 2.0f) temperature = 2.0f;
    float top_p = jtop_p;
    if (!(top_p > 0.0f && top_p <= 1.0f)) top_p = 0.9f;

    g_stop.store(false, std::memory_order_relaxed);

    // 毎回の生成を独立させる（前回の KV キャッシュを捨てる）
    llama_memory_clear(llama_get_memory(eng->ctx), true);

    // サンプラーチェーン
    llama_sampler * smpl = nullptr;
    {
        llama_sampler_chain_params sparams = llama_sampler_chain_default_params();
        sparams.no_perf = true;
        smpl = llama_sampler_chain_init(sparams);
        if (smpl == nullptr) {
            set_error("failed to create sampler chain");
            return nullptr;
        }
        if (temperature <= 0.0f) {
            llama_sampler_chain_add(smpl, llama_sampler_init_greedy());
        } else {
            llama_sampler_chain_add(smpl, llama_sampler_init_top_p(top_p, 1));
            llama_sampler_chain_add(smpl, llama_sampler_init_temp(temperature));
            llama_sampler_chain_add(smpl, llama_sampler_init_dist(LLAMA_DEFAULT_SEED));
        }
    }

    llama_batch_ext * batch = llama_batch_ext_init(eng->ctx);
    if (batch == nullptr) {
        llama_sampler_free(smpl);
        set_error("failed to create llama batch");
        return nullptr;
    }

    std::string full_text;
    std::string pending_bytes;
    int n_generated = 0;
    int n_pos = 0;
    bool stopped = false;
    bool failed = false;

    auto flush_pending = [&](bool final_flush) -> bool {
        const size_t emit_len = final_flush ? pending_bytes.size()
                                            : utf8_complete_prefix_len(pending_bytes);
        if (emit_len == 0) return true;
        std::string piece = pending_bytes.substr(0, emit_len);
        pending_bytes.erase(0, emit_len);
        full_text += piece;
        return call_on_token(env, callback, cb_mid, piece);
    };

    // --- プロンプトを n_batch ごとに処理 ---
    const int chunk_limit = (n_batch > 0) ? n_batch : 512;
    int prompt_done = 0;
    while (prompt_done < static_cast<int>(prompt_tokens.size())) {
        if (g_stop.load(std::memory_order_relaxed)) {
            stopped = true;
            break;
        }
        const int chunk = std::min(chunk_limit, static_cast<int>(prompt_tokens.size()) - prompt_done);
        llama_batch_ext_clear(batch);
        bool add_ok = true;
        for (int i = 0; i < chunk; ++i) {
            const int32_t idx = llama_batch_ext_add_token(batch, 0, prompt_tokens[static_cast<size_t>(prompt_done + i)]);
            if (idx < 0) {
                set_error("failed to add prompt token to batch");
                add_ok = false;
                break;
            }
            llama_pos pos = static_cast<llama_pos>(n_pos + i);
            if (!llama_batch_ext_set_pos(batch, idx, &pos)) {
                set_error("failed to set prompt token position");
                add_ok = false;
                break;
            }
        }
        if (!add_ok) {
            failed = true;
            break;
        }
        const bool is_last_chunk = (prompt_done + chunk == static_cast<int>(prompt_tokens.size()));
        if (is_last_chunk) {
            llama_batch_ext_set_output_logits(batch, chunk - 1, true);
        }
        const int32_t rc = llama_process(eng->ctx, LLAMA_PROCESS_TYPE_DECODE, batch);
        if (rc != 0) {
            if (rc == 2 || g_stop.load(std::memory_order_relaxed)) {
                stopped = true;
                break;
            }
            set_error("llama_process (prompt) failed: " + std::to_string(rc));
            failed = true;
            break;
        }
        n_pos += chunk;
        prompt_done += chunk;
    }

    // --- 1 トークンずつ生成 ---
    while (!failed && !stopped && n_generated < max_tokens) {
        if (g_stop.load(std::memory_order_relaxed)) {
            stopped = true;
            break;
        }

        const llama_token new_token = llama_sampler_sample(smpl, eng->ctx, -1);
        if (new_token == LLAMA_TOKEN_NULL) {
            set_error("sampler returned LLAMA_TOKEN_NULL");
            failed = true;
            break;
        }
        if (llama_vocab_is_eog(vocab, new_token)) {
            break;
        }
        ++n_generated;

        char buf[256];
        int32_t np = llama_token_to_piece(vocab, new_token, buf, static_cast<int32_t>(sizeof(buf)), 0, false);
        if (np < 0) {
            // バッファ不足（負値は必要バイト数）
            const int32_t need_bytes = -np;
            if (need_bytes > 0 && need_bytes < (1 << 20)) {
                std::vector<char> big(static_cast<size_t>(need_bytes) + 1);
                np = llama_token_to_piece(vocab, new_token, big.data(),
                                          static_cast<int32_t>(big.size()), 0, false);
                if (np < 0) {
                    set_error("failed to convert token to piece");
                    failed = true;
                    break;
                }
                if (np > 0) pending_bytes.append(big.data(), static_cast<size_t>(np));
            } else {
                set_error("failed to convert token to piece");
                failed = true;
                break;
            }
        } else if (np > 0) {
            pending_bytes.append(buf, static_cast<size_t>(np));
        }

        if (!flush_pending(false)) {
            failed = true;
            break;
        }

        if (n_generated >= max_tokens) break;

        if (g_stop.load(std::memory_order_relaxed)) {
            stopped = true;
            break;
        }

        // 生成したトークンを次ステップの入力として与える
        llama_batch_ext_clear(batch);
        const int32_t idx = llama_batch_ext_add_token(batch, 0, new_token);
        if (idx < 0) {
            set_error("failed to add sampled token to batch");
            failed = true;
            break;
        }
        llama_pos pos = static_cast<llama_pos>(n_pos);
        if (!llama_batch_ext_set_pos(batch, idx, &pos)) {
            set_error("failed to set sampled token position");
            failed = true;
            break;
        }
        llama_batch_ext_set_output_logits(batch, idx, true);
        const int32_t rc = llama_process(eng->ctx, LLAMA_PROCESS_TYPE_DECODE, batch);
        if (rc != 0) {
            if (rc == 2 || g_stop.load(std::memory_order_relaxed)) {
                stopped = true;
                break;
            }
            set_error("llama_process (token) failed: " + std::to_string(rc));
            failed = true;
            break;
        }
        n_pos += 1;
    }

    if (!failed) {
        // 停止時も、保留中のバイト列（途中の不完全 UTF-8 は除く）を最後に流す
        if (stopped) {
            // 不完全な末尾はそのまま捨てず、完全な部分だけ流す
            pending_bytes.clear();
        } else if (!flush_pending(true)) {
            failed = true;
        }
    } else {
        // エラーで中断した場合も、すでに確定した文字は callback へ届いている
        pending_bytes.clear();
    }

    llama_batch_ext_free(batch);
    llama_sampler_free(smpl);

    if (failed) {
        return nullptr;
    }
    return utf8_to_jstring(env, full_text);
    } catch (const std::exception & e) {
        set_error(std::string("native exception (generate): ") + e.what());
        return nullptr;
    } catch (...) {
        set_error("unknown native exception (generate)");
        return nullptr;
    }
}

} // extern "C"
