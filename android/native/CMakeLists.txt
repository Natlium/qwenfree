# QwenFree ~Local: llama.cpp ネイティブライブラリ（libqwenfree_llama.so）の CMake 定義
#
# 使い方（GitHub Actions / 手元の Android NDK で）:
#   cmake -S android/native -B build-native -G Ninja \
#     -DCMAKE_TOOLCHAIN_FILE="$ANDROID_NDK_HOME/build/cmake/android.toolchain.cmake" \
#     -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-29 -DANDROID_STL=c++_static \
#     -DCMAKE_BUILD_TYPE=Release \
#     -DLLAMA_CPP_DIR=/path/to/llama.cpp
#   cmake --build build-native --target qwenfree_llama
#
# llama.cpp は b13638 (commit cbe12fcefd4a7380bc3fafce8b91f6309e0f79f4) を前提にしている。
# qwenfree_llama_jni.cpp は b13638 の拡張バッチ API（llama_batch_ext_* / llama_process）を使う。

cmake_minimum_required(VERSION 3.18...3.28)
project(qwenfree_llama C CXX)

if(NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release CACHE STRING "Build type" FORCE)
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

# ---- llama.cpp の場所 ----
# -DLLAMA_CPP_DIR=... / 環境変数 LLAMA_CPP_DIR / 既定の相対パス の順で解決する
if(NOT DEFINED LLAMA_CPP_DIR OR "${LLAMA_CPP_DIR}" STREQUAL "")
    if(DEFINED ENV{LLAMA_CPP_DIR} AND NOT "$ENV{LLAMA_CPP_DIR}" STREQUAL "")
        set(LLAMA_CPP_DIR "$ENV{LLAMA_CPP_DIR}")
    else()
        # qwenfree-local/android/native -> qwenfree-local/android -> qwenfree-local -> workspace
        get_filename_component(LLAMA_CPP_DIR "${CMAKE_CURRENT_LIST_DIR}/../../../../llama.cpp" ABSOLUTE)
    endif()
endif()
if(NOT EXISTS "${LLAMA_CPP_DIR}/include/llama.h" OR NOT EXISTS "${LLAMA_CPP_DIR}/CMakeLists.txt")
    message(FATAL_ERROR "LLAMA_CPP_DIR に llama.cpp のソースが見つかりません: ${LLAMA_CPP_DIR}")
endif()
message(STATUS "QwenFree native: LLAMA_CPP_DIR=${LLAMA_CPP_DIR}")

# ---- llama.cpp を軽量化するオプション（add_subdirectory の前に設定） ----
set(LLAMA_BUILD_TESTS      OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_EXAMPLES   OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_SERVER     OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_TOOLS      OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_APP        OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_COMMON     OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_MTMD       OFF CACHE BOOL "" FORCE)
set(LLAMA_OPENSSL          OFF CACHE BOOL "" FORCE)
set(LLAMA_ALL_WARNINGS     OFF CACHE BOOL "" FORCE)
set(LLAMA_FATAL_WARNINGS   OFF CACHE BOOL "" FORCE)

# 単一の libqwenfree_llama.so に llama.cpp / ggml を静的リンクする
set(BUILD_SHARED_LIBS      OFF CACHE BOOL "" FORCE)
set(GGML_BACKEND_DL        OFF CACHE BOOL "" FORCE)
set(GGML_CPU_ALL_VARIANTS  OFF CACHE BOOL "" FORCE)
set(GGML_NATIVE            OFF CACHE BOOL "" FORCE)
set(GGML_OPENMP            OFF CACHE BOOL "" FORCE)
set(GGML_LLAMAFILE         OFF CACHE BOOL "" FORCE)
set(GGML_CCACHE            OFF CACHE BOOL "" FORCE)
set(GGML_ALL_WARNINGS      OFF CACHE BOOL "" FORCE)

add_subdirectory("${LLAMA_CPP_DIR}" "${CMAKE_CURRENT_BINARY_DIR}/llama.cpp" EXCLUDE_FROM_ALL)

# ---- JNI ラッパー本体 ----
add_library(qwenfree_llama SHARED
    qwenfree_llama_jni.cpp
)

target_compile_features(qwenfree_llama PRIVATE cxx_std_17)
target_link_libraries(qwenfree_llama PRIVATE llama)

find_library(ANDROID_LOG_LIB log)
if(ANDROID_LOG_LIB)
    target_link_libraries(qwenfree_llama PRIVATE ${ANDROID_LOG_LIB})
endif()

# 16 KB ページサイズ対応（Android 15+ の 16 KB ページ端末向け）と、llama/ggml の内部シンボルを隠す指定
target_link_options(qwenfree_llama PRIVATE
    "-Wl,-z,max-page-size=16384"
    "-Wl,--exclude-libs,ALL"
)

# 出力先を固定（ワークフローから探しやすくする）
set_target_properties(qwenfree_llama PROPERTIES
    LIBRARY_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/native-lib"
    OUTPUT_NAME "qwenfree_llama"
)
