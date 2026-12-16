#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>

// CPU-side contact archive and per-frame staging for footstep decals/splashes.
// The archive is a bounded chronological ring; each rendered frame uploads a
// small deterministic selection to the graphics descriptor at set=2,binding=0.
// The uploaded layout is exactly:
//   vec4 meta;      // x = count, y = scene time
//   vec4 bounds;    // minX, minZ, maxX, maxZ (one metre of margin)
//   FootStamp steps[32];
//   struct FootStamp { vec4 pointTime; vec4 directionWeather; };
namespace contact {
inline constexpr float stepSpacing = 0.45f;
inline constexpr size_t ringCapacity = 192;
inline constexpr size_t frameCapacity = 32;
inline constexpr float boundsMargin = 1.0f;
inline constexpr float selectRadius = 24.0f;
inline constexpr float footOffset = 0.16f;
// A teleport or a camera reset must not spray a line of stamps across the
// world. Normal walking moves well below this per-frame bound.
inline constexpr float maxFrameMove = 3.0f;

struct FootStamp {
    std::array<float, 4> pointTime{};       // x, y, z, event time
    std::array<float, 4> directionWeather{}; // unit XZ direction, signed weather, unused
};
struct Upload {
    std::array<float, 4> meta{};   // count, scene time, unused, unused
    std::array<float, 4> bounds{}; // minX, minZ, maxX, maxZ
    std::array<FootStamp, frameCapacity> steps{};
};
static_assert(sizeof(FootStamp) == 32);
static_assert(sizeof(Upload) == 2 * 16 + frameCapacity * sizeof(FootStamp));
static_assert(sizeof(Upload) == 1056); // std430: two vec4s plus 32*32 bytes

// Archive-only fields keep the foot alternation without changing the uploaded
// GLSL contract. The uploaded point already includes the left/right offset.
struct Step {
    float x{}, y{}, z{}, time{};
    float dx{}, dz{}, weather{}, unused{};
    bool left{};
    uint64_t sequence{};
};

class Trail {
    std::array<Step, ringCapacity> ring_{};
    size_t size_{}, next_{};
    uint64_t sequence_{};
    bool tracking_{};
    float lastX_{}, lastY_{}, lastZ_{}, sinceStamp_{};
    bool nextLeft_{true};

    size_t oldest() const { return size_ == ringCapacity ? next_ : 0; }
    const Step& chronological(size_t index) const {
        return ring_[(oldest() + index) % ringCapacity];
    }
    void push(float x, float y, float z, float dx, float dz, float time, float weather, bool left) {
        const float length = std::hypot(dx, dz);
        if (length > 1e-6f) {
            dx /= length;
            dz /= length;
        } else {
            dx = 0.0f;
            dz = 1.0f;
        }
        // Perpendicular (dz,-dx): consecutive stamps alternate around the
        // travelled centre line, so the result reads as left/right footsteps.
        const float side = left ? -footOffset : footOffset;
        Step step{};
        step.x = x + dz * side;
        step.y = y;
        step.z = z - dx * side;
        step.time = time;
        step.dx = dx;
        step.dz = dz;
        step.weather = std::clamp(weather, -1.0f, 1.0f);
        step.unused = 0.0f;
        step.left = left;
        step.sequence = sequence_++;
        ring_[next_] = step;
        next_ = (next_ + 1) % ringCapacity;
        if (size_ < ringCapacity) ++size_;
    }

public:
    void reset() {
        ring_.fill({});
        size_ = next_ = 0;
        sequence_ = 0;
        tracking_ = false;
        lastX_ = lastY_ = lastZ_ = sinceStamp_ = 0.0f;
        nextLeft_ = true;
    }
    size_t size() const { return size_; }
    const Step& step(size_t chronologicalIndex) const {
        return chronological(std::min(chronologicalIndex, size_ ? size_ - 1 : 0));
    }

    // Walk one sampled centre-line position. Stamps are interpolated at fixed
    // world-space spacing and only while grounded and not jumping. Returns
    // whether at least one stamp was added by this sample.
    bool advance(float x, float y, float z, float time, float weather, bool grounded, bool jumping) {
        if (!grounded || jumping) {
            // Do not connect a pre-jump or pre-ground sample to the landing.
            tracking_ = false;
            lastX_ = x;
            lastY_ = y;
            lastZ_ = z;
            sinceStamp_ = 0.0f;
            return false;
        }
        if (!tracking_) {
            tracking_ = true;
            lastX_ = x;
            lastY_ = y;
            lastZ_ = z;
            sinceStamp_ = 0.0f;
            return false;
        }
        const float dx = x - lastX_, dz = z - lastZ_;
        const float distance = std::hypot(dx, dz);
        if (distance <= 1e-6f) {
            lastY_ = y;
            return false;
        }
        if (distance > maxFrameMove) {
            lastX_ = x;
            lastY_ = y;
            lastZ_ = z;
            sinceStamp_ = 0.0f;
            return false;
        }
        const float ux = dx / distance, uz = dz / distance;
        const float dy = y - lastY_;
        float along{};
        float remaining = distance;
        bool stamped{};
        while (sinceStamp_ + remaining >= stepSpacing) {
            const float needed = stepSpacing - sinceStamp_;
            along += needed / distance;
            const float px = lastX_ + dx * along;
            const float py = lastY_ + dy * along;
            const float pz = lastZ_ + dz * along;
            push(px, py, pz, ux, uz, time, weather, nextLeft_);
            nextLeft_ = !nextLeft_;
            stamped = true;
            remaining -= needed;
            sinceStamp_ = 0.0f;
        }
        sinceStamp_ += remaining;
        lastX_ = x;
        lastY_ = y;
        lastZ_ = z;
        return stamped;
    }

    // Deterministic capture fixture: replace the archive with a short trail.
    // The caller supplies the centre-line start and direction; the usual
    // left/right offsets and event metadata are applied here.
    void seed(float x, float y, float z, float dx, float dz, float time,
              float weather, size_t count, float spacing = stepSpacing) {
        reset();
        const float length = std::hypot(dx, dz);
        if (length <= 1e-6f) {
            dx = 0.0f;
            dz = 1.0f;
        } else {
            dx /= length;
            dz /= length;
        }
        count = std::min(count, ringCapacity);
        for (size_t i = 0; i < count; ++i) {
            const float distance = float(i) * spacing;
            // A capture fixture is one moment, not faded history. Keeping all
            // event times at the capture time makes every seeded step readable
            // to both the snow-footprint and rainy-splash paths.
            push(x + dx * distance, y, z + dz * distance, dx, dz,
                 time, weather, nextLeft_);
            nextLeft_ = !nextLeft_;
        }
    }

    // Select at most 32 nearby stamps and write the exact std430 staging
    // layout. Missing/empty selections leave an all-zero block.
    void stage(float centerX, float centerZ, float sceneTime, Upload& out) const {
        out = {};
        if (!size_) return;
        struct Candidate { float distance; size_t order; };
        std::array<Candidate, ringCapacity> candidates{};
        size_t count{};
        for (size_t i = 0; i < size_; ++i) {
            const auto& s = chronological(i);
            const float distance = std::hypot(s.x - centerX, s.z - centerZ);
            if (distance <= selectRadius) candidates[count++] = {distance, i};
        }
        if (!count) return;
        std::sort(candidates.begin(), candidates.begin() + count, [](const auto& a, const auto& b) {
            if (a.distance != b.distance) return a.distance < b.distance;
            return a.order < b.order;
        });
        const size_t selected = std::min(count, frameCapacity);
        std::array<size_t, frameCapacity> chosen{};
        for (size_t i = 0; i < selected; ++i) chosen[i] = candidates[i].order;
        std::sort(chosen.begin(), chosen.begin() + selected);

        float minX = 0, minZ = 0, maxX = 0, maxZ = 0;
        for (size_t i = 0; i < selected; ++i) {
            const auto& s = chronological(chosen[i]);
            if (i == 0) {
                minX = maxX = s.x;
                minZ = maxZ = s.z;
            } else {
                minX = std::min(minX, s.x);
                maxX = std::max(maxX, s.x);
                minZ = std::min(minZ, s.z);
                maxZ = std::max(maxZ, s.z);
            }
            out.steps[i].pointTime = {s.x, s.y, s.z, s.time};
            out.steps[i].directionWeather = {s.dx, s.dz, s.weather, 0.0f};
        }
        out.meta = {float(selected), sceneTime, 0.0f, 0.0f};
        out.bounds = {minX - boundsMargin, minZ - boundsMargin,
                      maxX + boundsMargin, maxZ + boundsMargin};
    }
};
}
