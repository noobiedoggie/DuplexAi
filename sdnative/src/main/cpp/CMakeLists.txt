cmake_minimum_required(VERSION 3.22)
project(duplexsd LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# stable-diffusion.cpp ships its own patched ggml, so it lives in its own module and is
# linked statically with hidden symbols to never clash with llama.cpp's ggml in :app.
set(SD_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(SD_BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(SD_WEBP OFF CACHE BOOL "" FORCE)
set(SD_WEBM OFF CACHE BOOL "" FORCE)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(GGML_NATIVE OFF CACHE BOOL "" FORCE)
set(GGML_OPENMP OFF CACHE BOOL "" FORCE)
# Every arm64 phone since ~2018 (Cortex-A55/A75 and newer) has dotprod + fp16.
set(GGML_CPU_ARM_ARCH "armv8.2-a+dotprod+fp16" CACHE STRING "" FORCE)

include(FetchContent)
FetchContent_Declare(sdcpp
    GIT_REPOSITORY https://github.com/leejet/stable-diffusion.cpp
    GIT_TAG        master-1173-95bb623
    GIT_SHALLOW    TRUE
    GIT_SUBMODULES ggml)
FetchContent_MakeAvailable(sdcpp)

add_library(duplexsd SHARED duplex_sd.cpp)
target_link_libraries(duplexsd stable-diffusion android log)
target_link_options(duplexsd PRIVATE "-Wl,--exclude-libs,ALL")
