#pragma once
#include <algorithm>
#include <cmath>

struct MoveDelta { float x, y, z; };
// WASD displacement before terrain probing. Flight follows the full normalized
// look direction; walking stays horizontal. Normalizing the combined input
// keeps diagonals at the same speed as cardinal movement.
inline MoveDelta movementDelta(float yaw, float pitch, float forwardInput, float rightInput, bool walking, float distance) {
    const float lookScale = walking ? 1.0f : std::cos(pitch);
    const float lookX = std::sin(yaw) * lookScale;
    const float lookY = walking ? 0.0f : std::sin(pitch);
    const float lookZ = std::cos(yaw) * lookScale;
    const float rightX = std::cos(yaw), rightZ = -std::sin(yaw);
    const float scale = distance / std::max(1.0f, std::hypot(forwardInput, rightInput));
    return {(lookX * forwardInput + rightX * rightInput) * scale,
        lookY * forwardInput * scale,
        (lookZ * forwardInput + rightZ * rightInput) * scale};
}

// Height above the terrain probe, independent of changes in ground elevation.
// Retained as a small testable spring model; walking uses WalkMotion below.
struct JumpMotion {
    float height{}, velocity{};
    bool held{};
    void advance(float dt, bool pressed) {
        if (pressed && !held && height == 0.0f) velocity = 5.6f;
        held = pressed;
        if (height <= 0.0f && velocity <= 0.0f) return;
        constexpr float gravity = 15.0f;
        const float t = std::clamp(dt,0.0f,0.1f);
        height += (velocity-.5f*gravity*t)*t;
        velocity -= gravity*t;
        if (height <= 0.0f && velocity <= 0.0f) height = velocity = 0.0f;
    }
};

// Absolute walking camera height and its independent vertical velocity. A
// ground probe only updates the latest support: it does not pull the eye down
// when the player has walked or jumped off a ledge. probeReady (a support
// sample exists) is deliberately separate from grounded (the eye is standing
// on that support), so an airborne probe can update the landing surface without
// cancelling a jump or allowing a second one.
struct WalkMotion {
    static constexpr float eyeHeight = 1.7f;
    static constexpr float gravity = 15.0f;
    static constexpr float jumpSpeed = 5.6f;
    // Asynchronous probes lag the eye. These bounds accept normal steps and
    // terrain grade while refusing to teleport up a wall or stay glued to a
    // cliff after the support has dropped away.
    static constexpr float maxStepUp = 0.65f, maxStepDown = 0.65f;
    static constexpr float maxSlopeSquared = 1.65f;

    float eye{};             // absolute camera Y, not an offset from the probe
    float velocity{};        // independent vertical velocity in m/s
    float support{};         // latest probed support surface height
    float supportDX{}, supportDZ{};
    bool probeReady{}, grounded{}, jumpHeld{};

    void reset() { *this = {}; }

    // Consume one support sample. The first sample snaps the camera to the
    // deterministic walking eye height. Later samples land a descending jump on
    // the latest support, follow small steps while grounded, and leave the
    // ground when that support has fallen more than one walkable step below the
    // absolute eye.
    void observe(float height, float slopeX, float slopeZ) {
        support = height;
        supportDX = slopeX;
        supportDZ = slopeZ;
        if (!probeReady) {
            probeReady = true;
            eye = height + eyeHeight;
            velocity = 0.0f;
            grounded = true;
            return;
        }
        const float target = height + eyeHeight;
        if (!grounded) {
            if (velocity <= 0.0f && eye <= target) {
                eye = target;
                velocity = 0.0f;
                grounded = true;
            }
            return;
        }
        if (target < eye - maxStepDown) {
            // The support fell away. Keep the absolute height and let gravity
            // take over instead of gluing the eye to the lower surface.
            grounded = false;
            velocity = 0.0f;
            return;
        }
        eye = target;
        velocity = 0.0f;
    }

    // Advance one walking frame. `desired` is horizontal only. Grounded motion
    // may slide against a steep uphill and follows a step within maxStepUp;
    // airborne motion never subtracts the support slope. Returns the actual
    // horizontal displacement after those corrections. A jump can start only
    // from grounded support, so pressing again mid-air never resets velocity.
    MoveDelta step(float dt, MoveDelta desired, bool jumpPressed) {
        const bool jump = probeReady && grounded && jumpPressed && !jumpHeld;
        jumpHeld = jumpPressed;
        if (!probeReady) return {};
        MoveDelta actual{desired.x, 0.0f, desired.z};
        if (jump) {
            grounded = false;
            velocity = jumpSpeed;
        }
        if (grounded) {
            const float rise = supportDX*actual.x + supportDZ*actual.z;
            const float slopeSquared = supportDX*supportDX + supportDZ*supportDZ;
            if (rise > 0.0f && slopeSquared > maxSlopeSquared) {
                actual.x -= supportDX*rise/slopeSquared;
                actual.z -= supportDZ*rise/slopeSquared;
            }
            const float target = support + supportDX*actual.x + supportDZ*actual.z + eyeHeight;
            const float change = target - eye;
            if (change > maxStepUp) {
                // Too tall to step onto. Keep the eye and support while the
                // player continues to face the wall.
                actual = {};
            } else if (change < -maxStepDown) {
                // Stepping over an edge starts a fall from the old absolute
                // height; the horizontal move itself is not cancelled.
                grounded = false;
                velocity = 0.0f;
            } else {
                eye = target;
                velocity = 0.0f;
            }
        }
        if (!grounded) {
            const float t = std::clamp(dt, 0.0f, 0.1f);
            eye += (velocity - .5f*gravity*t)*t;
            velocity -= gravity*t;
            const float target = support + supportDX*actual.x + supportDZ*actual.z + eyeHeight;
            if (velocity <= 0.0f && eye <= target) {
                eye = target;
                velocity = 0.0f;
                grounded = true;
            }
        }
        return actual;
    }
};
