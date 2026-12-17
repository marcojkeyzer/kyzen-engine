#pragma once
#include "hud.hpp"
#include <array>
#include <cstdio>
#include <numbers>
#include <optional>
#include <stdexcept>
#include <string_view>

namespace settings {
enum Control { Seed, Lod, Foothills, Mountains, Smoothness, Haze, Sun, Ocean, Inland, Hud, Speed, Materials, Clouds, Weather, Grass, Forest, Groves, Wind, Fov, Ssdm, Count };
struct Spec { std::string_view key, label, unit; int min, max, step, initial; };
inline constexpr std::array<Spec, Count> specs{{
    {"seed", "WORLD SEED", "", 0, 999, 1, 0},
    {"lod", "TERRAIN LOD", " PC", 0, 100, 5, 55},
    {"foothills", "FOOTHILL HEIGHT", " PC", 0, 200, 5, 100},
    {"mountains", "MOUNTAIN HEIGHT", " M", 0, 840, 20, 420},
    {"smoothness", "SMOOTH LIGHTING", " PC", 0, 100, 5, 100},
    {"haze", "HORIZON HAZE", " PC", 0, 100, 5, 20},
    {"sun", "SUN ELEVATION", " DEG", -10, 85, 5, 42},
    {"ocean", "OCEAN", "", 0, 1, 1, 0},
    {"inland", "RIVERS & LAKES", "", 0, 1, 1, 0},
    {"hud", "PERFORMANCE HUD", "", 0, 1, 1, 1},
    {"speed", "FLIGHT SPEED", " M/S", 10, 2000, 5, 45},
    {"materials", "TERRAIN MATERIALS", "", 0, 2, 1, 2},
    {"clouds", "CLOUD COVERAGE", " PC", 0, 100, 1, 52},
    {"weather", "WEATHER", "", -100, 100, 5, 0},
    {"grass", "GRASS COVER", " PC", 0, 100, 5, 95},
    {"forest", "FOREST DENSITY", " PC", 0, 100, 5, 88},
    {"groves", "DISTANT CROWNS", "", 0, 1, 1, 1},
    {"wind", "WIND", " PC", 0, 100, 5, 55},
    {"fov", "FIELD OF VIEW", " DEG", 50, 150, 5, 100},
    {"ssdm", "SCREEN-SPACE RELIEF", "", 0, 1, 1, 1},
}};
// FOV is a genuine vertical angle in degrees. The renderer's projection scale
// needs radians, so convert at the boundary. Earlier builds used a 60-degree
// vertical field; pass --set fov 60 for that exact legacy view.
inline constexpr float radiansPerDegree = std::numbers::pi_v<float> / 180.0f;
inline constexpr float verticalFov(int degrees) {
    return float(degrees) * radiansPerDegree;
}
// Weather is signed and step-quantized before it reaches scene.w: negative is
// rain, positive is snow, and zero disables precipitation completely. The
// shader-facing API is normalized to -1..1, so these constants mirror the
// weatherScale/weatherBias/weatherStep decoder in view.glsl.
inline constexpr int weatherScale = 131072;
inline constexpr int weatherBias = 20;
inline constexpr float weatherStep = 0.05f;
inline constexpr int weatherTicks(int value) {
    const auto& spec = specs[Weather];
    const int offset = std::clamp(value, spec.min, spec.max) - spec.min;
    return spec.min + ((offset + spec.step / 2) / spec.step) * spec.step;
}
inline constexpr int weatherPacking(int value) {
    return weatherScale * (weatherTicks(value) / specs[Weather].step + weatherBias);
}
// Assert the shader's normalized step and the packing scale/step relationship.
static_assert(specs[Weather].min == -100 && specs[Weather].max == 100
    && specs[Weather].step == 5, "sync weather slider with view.glsl packing");
static_assert(weatherScale == (1 << 17) && weatherBias == 20 && weatherStep == 0.05f,
    "sync weather decoder with view.glsl");
static_assert(weatherStep == float(specs[Weather].step) / float(specs[Weather].max));
static_assert(weatherBias * specs[Weather].step == specs[Weather].max);
static_assert(specs[Weather].min == -specs[Weather].max);
static_assert(weatherPacking(0) == weatherBias * weatherScale);
static_assert(weatherPacking(specs[Weather].step) - weatherPacking(0) == weatherScale);
static_assert(weatherPacking(specs[Weather].min) == 0);
static_assert(weatherPacking(specs[Weather].max) == 2 * weatherBias * weatherScale);
inline constexpr std::string_view weatherLabel(int value) {
    return value < 0 ? "RAIN" : value > 0 ? "SNOW" : "CLEAR";
}
// Signed event value in the shader's strict -1..1 weather API.
inline constexpr float weatherNormalized(int value) {
    return float(weatherTicks(value)) / float(specs[Weather].max);
}
// Lower scene.w bits (wind/material/forest/groves) must stay below one weather
// step: view.glsl decodes weather with floor(scene.w / weatherScale).
inline constexpr int lowScenePacking = 1024 * specs[Wind].max + 512 * specs[Groves].max
    + 128 * specs[Materials].max + specs[Forest].max;
static_assert(lowScenePacking < weatherScale, "weather scale must clear lower scene.w bits");
// Keep the complete scene.w packing inside float's exact integer range.
inline constexpr int maxScenePacking = lowScenePacking + weatherPacking(specs[Weather].max);
static_assert(maxScenePacking < (1 << 23));
struct Values {
    std::array<int, Count> data{};
    Values() { for (size_t i = 0; i < data.size(); ++i) data[i] = specs[i].initial; }
    int operator[](Control key) const { return data[key]; }
    void set(Control key, int value) {
        if (key == Weather) value = weatherTicks(value);
        data[key] = std::clamp(value, specs[key].min, specs[key].max);
    }
};
inline bool scrollFlightSpeed(Values& values, double& remainder, double delta) {
    remainder += std::clamp(delta,-40.0,40.0);
    const int steps = static_cast<int>(remainder);
    remainder -= steps;
    const int before = values[Speed];
    int speed = before;
    const int direction = steps < 0 ? -1 : 1;
    for (int i = 0; i < (steps < 0 ? -steps : steps); ++i) {
        const int step = std::max(specs[Speed].step,((speed+30)/75)*5);
        speed = std::clamp(speed+direction*step,specs[Speed].min,specs[Speed].max);
    }
    values.set(Speed,speed);
    return values[Speed] != before;
}
inline std::optional<Control> find(std::string_view key) {
    for (size_t i = 0; i < specs.size(); ++i) if (specs[i].key == key) return static_cast<Control>(i);
    return std::nullopt;
}

// Layout and hit boxes use the same logical panel coordinates, independent of DPI.
inline constexpr float width = 342, buttonWidth = 176, buttonHeight = 31, header = 60, rowHeight = 31;
inline constexpr float panelHeight = header + int(Count)*rowHeight + 30;
inline constexpr float trackX = 15, trackW = 312;
struct Menu {
    hud::Overlay overlay;
    bool open{}, dirty = true;
    int selected{}, dragging = -1;

    float w() const { return open ? width : buttonWidth; }
    float h() const { return open ? panelHeight : buttonHeight; }
    void toggle() { open = !open; dragging = -1; dirty = true; }
    void slide(float x, Values& values) {
        if (dragging < 0) return;
        const auto key = static_cast<Control>(dragging);
        const auto& spec = specs[key];
        const float t = std::clamp((x - trackX) / trackW, 0.0f, 1.0f);
        const int value = spec.min + spec.step * int(std::round(t * (spec.max-spec.min) / spec.step));
        if (values[key] != value) { values.set(key, value); dirty = true; }
    }
    void action(std::string_view command, Values& values) {
        if (command == "toggle") toggle();
        else if (command == "down" || command == "up") {
            selected = (selected + (command == "down" ? 1 : Count-1)) % Count;
            dirty = true;
        } else if (command == "left" || command == "right") {
            const auto key = static_cast<Control>(selected);
            values.set(key, values[key] + specs[key].step * (command == "right" ? 1 : -1));
            dirty = true;
        } else throw std::runtime_error("Unknown settings action");
    }
    bool click(float x, float y, Values& values) {
        dragging = -1;
        if (x < 0 || x >= w() || y < 0 || y >= h()) return false;
        if (!open || y < buttonHeight) { toggle(); return true; }
        if (y < header || y >= header + int(Count)*rowHeight) return true;
        selected = int((y - header) / rowHeight);
        const auto key = static_cast<Control>(selected);
        const auto& spec = specs[key];
        const float rowY = y - header - selected*rowHeight;
        if (spec.max == 1) values.set(key, 1 - values[key]);
        else if (rowY >= 15 && x >= trackX && x <= trackX + trackW) {
            dragging = selected;
            slide(x, values);
        }
        dirty = true;
        return true;
    }
    void update(const Values& values) {
        if (!dirty) return;
        dirty = false;
        overlay.count = 0;
        ++overlay.version;
        constexpr uint32_t mint = 0x7df4ce, text = 0xe4f1ff, dim = 0x9caec5;
        overlay.rect(0, 0, w(), h(), 0x33475d);
        overlay.rect(1, 1, w() - 2, h() - 2, 0x101a28);
        overlay.rect(1, 1, w() - 2, buttonHeight - 1, 0x192a3b);
        overlay.rect(1, 1, 3, buttonHeight - 1, mint);
        overlay.text(15, 10, open ? 1.5f : 1.25f, text, "ENGINE SETTINGS");
        overlay.text(open ? 265 : 143, 12, 1, mint, open ? "TAB CLOSE" : "TAB");
        if (!open) return;
        overlay.text(15, 42, 1, dim, "LIVE CONTROLS / NATIVE");
        for (int i = 0; i < Count; ++i) {
            const auto key = static_cast<Control>(i);
            const auto& spec = specs[i];
            const float y = header + rowHeight*i;
            if (i == selected) overlay.rect(6, y, width - 12, rowHeight - 1, 0x203748);
            overlay.text(15, y + 5, 1.15f, text, spec.label);
            char number[24];
            std::string_view value;
            if (i == Materials) {
                constexpr std::array names{"SIMPLE", "TEXTURED", "RELIEF"};
                value = names[values[key]];
            } else if (i == Weather) value = weatherLabel(values[key]);
            else if (spec.max == 1) value = values[key] ? "ON" : "OFF";
            else {
                std::snprintf(number, sizeof(number), "%d%.*s", values[key], int(spec.unit.size()), spec.unit.data());
                value = number;
            }
            overlay.text(width - 15 - 7.2f * value.size(), y + 5, 1.2f, mint, value);
            const float t = float(values[key] - spec.min) / (spec.max - spec.min);
            overlay.rect(trackX, y + 20, trackW, 4, 0x33475d);
            if (t > 0) overlay.rect(trackX, y + 20, trackW*t, 4, 0x439e96);
            overlay.rect(trackX + (trackW - 6)*t, y + 18, 6, 8, mint);
        }
        overlay.text(15, h() - 18, 1, dim, "DRAG SLIDERS OR USE ARROW KEYS");
    }
};
}
