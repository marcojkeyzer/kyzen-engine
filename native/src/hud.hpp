#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <string_view>

namespace hud {
struct Glyph {
    float x, y, w, h;
    uint32_t rgba, columns, lastColumn;
};
// Five column masks, low bit at the top. No font asset or texture upload.
inline uint64_t bitmap(char c) {
    using namespace std::literals;
    constexpr auto chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ.-:/"sv;
    constexpr uint64_t font[] = {
        0x3e5151493e, 0x00427f4000, 0x4261514946, 0x2141454b31, 0x1814127f10,
        0x2745454539, 0x3c4a494930, 0x0171090503, 0x3649494936, 0x064949291e,
        0x7e1111117e, 0x7f49494936, 0x3e41414122, 0x7f4141221c, 0x7f49494941,
        0x7f09090901, 0x3e41495132, 0x7f0808087f, 0x00417f4100, 0x2040413f01,
        0x7f08142241, 0x7f40404040, 0x7f020c027f, 0x7f0408107f, 0x3e4141413e,
        0x7f09090906, 0x3e4151215e, 0x7f09192946, 0x4649494931, 0x01017f0101,
        0x3f4040403f, 0x1f2040201f, 0x3f4038403f, 0x6314081463, 0x0708700807,
        0x6151494543, 0x0060600000, 0x0808080808, 0x0036360000, 0x2010080402,
    };
    static_assert(std::size(font) == chars.size());
    const auto index = chars.find(c);
    return index == chars.npos ? 0 : font[index];
}
inline constexpr float width = 278, height = 131;
inline constexpr size_t capacity = 512;
struct Overlay {
    std::array<Glyph, capacity> glyphs{};
    std::array<float, 39> history{};
    size_t count{}, cursor{};
    uint64_t version{};

    // Colors packed as sRGB bytes, then decoded on the GPU before the sRGB target.
    void rect(float x, float y, float w, float h, uint32_t rgb, uint64_t mask = 0x7f7f7f7f7f) {
        if (count == glyphs.size()) return;
        glyphs[count++] = {x, y, w, h, rgb, static_cast<uint32_t>(mask), static_cast<uint32_t>(mask >> 32)};
    }
    void text(float x, float y, float zoom, uint32_t rgb, std::string_view value) {
        for (char c : value) {
            if (auto mask = bitmap(c)) {
                // The literal table reads left-to-right; shader reads low byte first.
                mask = ((mask & 0xff) << 32) | ((mask & 0xff00) << 16) | (mask & 0xff0000)
                     | ((mask >> 16) & 0xff00) | (mask >> 32);
                rect(x, y, 5*zoom, 7*zoom, rgb, mask);
            }
            x += 6*zoom;
        }
    }
    void update(double fps, double gpuMs, uint32_t w, uint32_t h, uint32_t triangles,
                int draws, int seed, const char* mode, bool walking = false, int speed = 45) {
        count = 0;
        ++version;
        constexpr uint32_t mint = 0x7df4ce, pale = 0xe4f1ff, dim = 0x9caec5;
        rect(0, 0, width, height, 0x33475d);
        rect(1, 1, width-2, height-2, 0x101a28);
        rect(1, 1, 3, height-2, mint);
        text(13, 11, 1, dim, "KYZEN / NATIVE");
        text(211, 11, 1, mint, mode);
        char line[64];
        if (fps > 0.0) std::snprintf(line, sizeof(line), "%.0f FPS", std::min(fps, 99999.0));
        else std::snprintf(line, sizeof(line), "-- FPS");
        text(13, 25, 2.5f, pale, line);
        text(13, 49, 1, dim, "SUBMITTED / NOT DISPLAY");
        if (gpuMs >= 0.0) std::snprintf(line, sizeof(line), "GPU %.2f MS", gpuMs);
        else std::snprintf(line, sizeof(line), "GPU -- MS");
        text(13, 67, 1.25f, mint, line);
        if (fps > 0.0) std::snprintf(line, sizeof(line), "FRAME %.2f MS", 1000.0/fps);
        else std::snprintf(line, sizeof(line), "FRAME -- MS");
        text(13, 83, 1.25f, pale, line);
        std::snprintf(line, sizeof(line), "%uX%u / SEED %d", w, h, seed);
        text(13, 102, 1, dim, line);
        std::snprintf(line, sizeof(line), "%u TRIS / %d DRAWS", triangles, draws);
        text(13, 116, 1, dim, line);
        if (walking) std::snprintf(line,sizeof(line),"WALK");
        else std::snprintf(line,sizeof(line),"FLY %d",speed);
        text(221,116,1,dim,line);
        if (fps > 0.0) {
            history[cursor] = float(1000.0/fps);
            cursor = (cursor + 1) % history.size();
        }
        constexpr float graphX = 141, graphY = 64, graphH = 31;
        rect(graphX, graphY, 123, graphH, 0x182638);
        const float peak = std::max(1.0f, *std::max_element(history.begin(), history.end()));
        for (size_t i = 0; i < history.size(); ++i) {
            const float ms = history[(cursor + i) % history.size()];
            if (ms > 0.0f) {
                const float bar = std::max(1.0f, (graphH-2) * ms / peak);
                rect(graphX+3+3*i, graphY+graphH-bar, 2, bar, 0x429e92);
            }
        }
    }
};
}
