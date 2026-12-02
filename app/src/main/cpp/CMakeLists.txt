cmake_minimum_required(VERSION 3.22)
project(duplex LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

include(FetchContent)
# Pinned llama.cpp release; bump the tag to get newer model architectures.
FetchContent_Declare(llama
    GIT_REPOSITORY https://github.com/ggml-org/llama.cpp
    GIT_TAG        b12932
    GIT_SHALLOW    TRUE)
FetchContent_MakeAvailable(llama)

add_library(duplex SHARED duplex_llama.cpp)
target_link_libraries(duplex llama llama-common android log)
