#include "contact-trail.hpp"
#include "settings.hpp"
#include "walk-motion.hpp"
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <numbers>

int main() {
    using namespace settings;
    const auto expect = [](bool result) {
        if (!result) { std::cerr << "Settings control mismatch\n"; std::exit(1); }
    };
    Values values;
    const auto& fov = specs[Fov];
    expect(fov.key == "fov" && fov.label == "FIELD OF VIEW" && fov.unit == " DEG");
    expect(fov.min == 50 && fov.max == 150 && fov.step == 5 && fov.initial == 100);
    expect(values[Fov] == 100 && settings::find("fov") == Fov);
    constexpr float legacyFov = std::numbers::pi_v<float> / 3.0f;
    expect(std::abs(verticalFov(100) - 100.0f * radiansPerDegree) < 1e-6f);
    expect(std::abs(verticalFov(50) - 50.0f * radiansPerDegree) < 1e-6f);
    expect(std::abs(verticalFov(150) - 150.0f * radiansPerDegree) < 1e-6f);
    expect(std::abs(verticalFov(60) - legacyFov) < 1e-6f);
    expect(std::abs(radiansPerDegree - std::numbers::pi_v<float> / 180.0f) < 1e-6f);
    values.set(Fov, 0);
    expect(values[Fov] == 50);
    values.set(Fov, 999);
    expect(values[Fov] == 150);
    values.set(Fov, 60);
    expect(values[Fov] == 60 && std::abs(verticalFov(values[Fov]) - legacyFov) < 1e-6f);
    values.set(Fov, 100);
    expect(std::abs(weatherNormalized(-100) + 1.0f) < 1e-6f);
    expect(std::abs(weatherNormalized(0)) < 1e-6f);
    expect(std::abs(weatherNormalized(100) - 1.0f) < 1e-6f);
    expect(values[Wind] == 55);
    values.set(Wind, 100);
    expect(values[Wind] == 100);
    values.set(Wind, 55);
    const auto& weather = specs[Weather];
    expect(weather.key == "weather" && weather.label == "WEATHER");
    expect(weather.min == -100 && weather.max == 100 && weather.step == 5 && weather.initial == 0);
    expect(values[Weather] == 0 && settings::find("weather") == Weather);
    values.set(Weather, -100);
    expect(values[Weather] == -100 && weatherPacking(values[Weather]) == 0);
    values.set(Weather, 100);
    expect(values[Weather] == 100 && weatherPacking(values[Weather]) == 131072 * 40);
    values.set(Weather, 7);
    expect(values[Weather] == 5 && weatherPacking(values[Weather]) == 131072 * 21);
    values.set(Weather, -7);
    expect(values[Weather] == -5 && weatherPacking(values[Weather]) == 131072 * 19);
    values.set(Weather, 0);
    expect(weatherPacking(values[Weather]) == 131072 * 20);
    expect(weatherLabel(-5) == "RAIN" && weatherLabel(0) == "CLEAR" && weatherLabel(5) == "SNOW");
    expect(maxScenePacking < (1 << 23));
    Menu menu;
    expect(!menu.click(menu.w()+1, 12, values));
    expect(menu.click(12, 12, values) && menu.open);
    expect(menu.click(trackX + trackW/2, header + rowHeight*int(Foothills) + 20, values));
    expect(menu.selected == Foothills && menu.dragging == Foothills && values[Foothills] == 100);
    menu.slide(trackX + trackW * 2, values);
    expect(values[Foothills] == 200);
    menu.slide(-20, values);
    expect(values[Foothills] == 0);
    menu.action("right", values);
    expect(values[Foothills] == 5);
    expect(menu.click(trackX, header + rowHeight*int(Ocean) + 20, values) && values[Ocean] == 1);
    menu.update(values);
    expect(menu.overlay.count < hud::capacity && menu.overlay.count > 150);
    Menu weatherMenu;
    weatherMenu.open = true;
    const float weatherRow = header + rowHeight * int(Weather);
    expect(weatherMenu.click(trackX + trackW/2, weatherRow + 20, values));
    expect(weatherMenu.selected == Weather && weatherMenu.dragging == Weather && values[Weather] == 0);
    weatherMenu.slide(trackX - trackW, values);
    expect(values[Weather] == -100);
    weatherMenu.slide(trackX + trackW * 2, values);
    expect(values[Weather] == 100);
    weatherMenu.slide(trackX + trackW * .5f, values);
    expect(values[Weather] == 0);
    weatherMenu.update(values);
    expect(weatherMenu.overlay.count < hud::capacity);
    const auto version = menu.overlay.version;
    menu.update(values);
    expect(menu.overlay.version == version);
    menu.action("toggle", values);
    expect(!menu.open && menu.dragging == -1);
    double wheel{};
    expect(!scrollFlightSpeed(values,wheel,.4) && values[Speed] == 45);
    expect(scrollFlightSpeed(values,wheel,.6) && values[Speed] == 50);
    expect(scrollFlightSpeed(values,wheel,100) && values[Speed] > 400);
    expect(scrollFlightSpeed(values,wheel,100) && values[Speed] == specs[Speed].max);
    expect(scrollFlightSpeed(values,wheel,-100) && values[Speed] < 200);
    expect(scrollFlightSpeed(values,wheel,-100) && values[Speed] == specs[Speed].min);
    constexpr float yaw = 0.4f, pitch = 0.7f, distance = 2.0f;
    const auto level = movementDelta(yaw,pitch,1,0,true,distance);
    expect(std::abs(level.y) < 1e-6f);
    expect(std::abs(std::hypot(level.x,level.z) - distance) < 1e-5f);
    const auto fly = movementDelta(yaw,pitch,1,0,false,distance);
    expect(std::abs(fly.x - std::sin(yaw)*std::cos(pitch)*distance) < 1e-5f);
    expect(std::abs(fly.y - std::sin(pitch)*distance) < 1e-5f);
    expect(std::abs(fly.z - std::cos(yaw)*std::cos(pitch)*distance) < 1e-5f);
    expect(std::abs(std::hypot(fly.x,fly.y,fly.z) - distance) < 1e-5f);
    const auto cardinal = movementDelta(yaw,pitch,1,0,false,distance);
    const auto diagonal = movementDelta(yaw,pitch,1,1,false,distance);
    expect(std::abs(std::hypot(diagonal.x,diagonal.y,diagonal.z) - distance) < 1e-5f);
    expect(std::abs(diagonal.x - cardinal.x) > 1e-4f);
    const auto walkDiagonal = movementDelta(yaw,pitch,1,1,true,distance);
    expect(std::abs(std::hypot(walkDiagonal.x,walkDiagonal.z) - distance) < 1e-5f);
    JumpMotion zeroDt;
    zeroDt.advance(0.0f,true);
    expect(zeroDt.height == 0.0f && zeroDt.velocity > 0.0f);
    zeroDt.advance(1.0f/60,true);
    expect(zeroDt.height > 0.0f);
    JumpMotion jump;
    for (int i=0;i<23;++i) jump.advance(1.0f/60,true);
    expect(jump.height > 1.0f && jump.height < 1.1f);
    for (int i=0;i<60;++i) jump.advance(1.0f/60,true);
    expect(jump.height == 0.0f && jump.velocity == 0.0f);
    jump.advance(1.0f/60,false);
    jump.advance(1.0f/60,true);
    expect(jump.height > 0.0f);

    // Walking keeps an absolute eye and its own vertical velocity. The first
    // probe is the deterministic snap, while a later support sample is only
    // the surface to follow or land on. Probe readiness and contact with the
    // ground are separate states.
    WalkMotion snap;
    expect(!snap.probeReady && !snap.grounded && snap.eye == 0.0f);
    snap.observe(8.0f, 0.0f, 0.0f);
    expect(snap.probeReady && snap.grounded);
    expect(std::abs(snap.eye - (8.0f + WalkMotion::eyeHeight)) < 1e-6f);
    const auto stay = snap.step(1.0f/60,{0.0f,0.0f,0.0f},false);
    expect(stay.x == 0.0f && stay.z == 0.0f && snap.grounded);
    snap.observe(8.4f, 0.0f, 0.0f);
    expect(snap.grounded && std::abs(snap.eye - (8.4f + WalkMotion::eyeHeight)) < 1e-6f);
    snap.observe(8.1f, 0.0f, 0.0f);
    expect(snap.grounded && std::abs(snap.eye - (8.1f + WalkMotion::eyeHeight)) < 1e-6f);

    // An unwalkably steep uphill still projects its uphill component out; a
    // small support step is accepted instead of being treated as a cliff.
    WalkMotion slope;
    slope.observe(0.0f, 2.0f, 0.0f);
    const auto uphill = slope.step(1.0f/60,{1.0f,0.0f,0.0f},false);
    expect(std::abs(uphill.x) < 1e-6f && std::abs(uphill.z) < 1e-6f);
    expect(slope.grounded && std::abs(slope.eye - WalkMotion::eyeHeight) < 1e-6f);
    WalkMotion gentle;
    gentle.observe(0.0f, 0.2f, 0.0f);
    const auto stepUp = gentle.step(1.0f/60,{1.0f,0.0f,0.0f},false);
    expect(std::abs(stepUp.x - 1.0f) < 1e-6f);
    expect(gentle.grounded && std::abs(gentle.eye - (0.2f + WalkMotion::eyeHeight)) < 1e-6f);
    WalkMotion wall;
    wall.observe(0.0f, 1.2f, 0.0f);
    const auto intoWall = wall.step(1.0f/60,{0.6f,0.0f,0.0f},false);
    expect(intoWall.x == 0.0f && intoWall.z == 0.0f && wall.grounded);
    expect(std::abs(wall.eye - WalkMotion::eyeHeight) < 1e-6f);

    // Step off a ledge: a support drop larger than one walkable step starts a
    // free fall from the old absolute height. Horizontal input is not projected
    // onto the support slope while airborne, and landing uses the latest probe.
    WalkMotion ledge;
    ledge.observe(10.0f, 0.0f, 0.0f);
    const float ledgeEye = ledge.eye;
    ledge.observe(5.0f, 3.0f, 0.0f);
    expect(!ledge.grounded && ledge.velocity == 0.0f);
    expect(std::abs(ledge.eye - ledgeEye) < 1e-6f);
    const auto airMove = ledge.step(1.0f/60,{0.25f,0.0f,0.0f},false);
    expect(std::abs(airMove.x - 0.25f) < 1e-6f && airMove.z == 0.0f);
    expect(ledge.eye < ledgeEye);
    ledge.observe(5.0f, 0.0f, 0.0f);
    for (int i = 0; i < 600 && !ledge.grounded; ++i)
        ledge.step(1.0f/60,{0.0f,0.0f,0.0f},false);
    expect(ledge.grounded && std::abs(ledge.eye - (5.0f + WalkMotion::eyeHeight)) < 1e-5f);

    // Jump off a cliff: the jump owns the vertical velocity and the falling
    // support never pulls the eye down. A held or re-pressed jump while
    // airborne cannot add velocity or reset the arc.
    WalkMotion cliff;
    cliff.observe(4.0f, 0.0f, 0.0f);
    const float cliffEye = cliff.eye;
    cliff.step(0.0f,{0.0f,0.0f,0.0f},true);
    expect(!cliff.grounded && cliff.velocity == WalkMotion::jumpSpeed);
    expect(std::abs(cliff.eye - cliffEye) < 1e-6f);
    for (int i = 0; i < 20; ++i)
        cliff.step(1.0f/60,{1.0f/60,0.0f,0.0f},true);
    const float rising = cliff.eye;
    expect(rising > cliffEye + 0.5f);
    cliff.observe(0.0f, 0.0f, 0.0f);
    expect(!cliff.grounded && std::abs(cliff.eye - rising) < 1e-6f);
    cliff.step(1.0f/60,{0.0f,0.0f,0.0f},false);
    const float falling = cliff.velocity;
    cliff.step(1.0f/60,{0.0f,0.0f,0.0f},true);
    expect(!cliff.grounded && cliff.velocity < falling && cliff.velocity < WalkMotion::jumpSpeed);
    for (int i = 0; i < 600 && !cliff.grounded; ++i)
        cliff.step(1.0f/60,{0.0f,0.0f,0.0f},false);
    expect(cliff.grounded && std::abs(cliff.eye - WalkMotion::eyeHeight) < 1e-5f);

    // Contact archive: fixed world spacing, left/right alternation, bounded
    // ring, weather at the event, and the exact 32-entry staging contract.
    contact::Trail trail;
    expect(trail.size() == 0);
    expect(!trail.advance(0, 0, 0, 0, 0, true, false));
    float centre = 0;
    for (int i = 1; i <= 20; ++i) {
        centre = 0.05f * float(i);
        trail.advance(centre, 0, 0, float(i) / 60.0f, -0.75f, true, false);
    }
    expect(trail.size() == 2);
    expect(std::abs(trail.step(0).x - 0.45f) < 1e-5f);
    expect(std::abs(trail.step(1).x - 0.90f) < 1e-5f);
    expect(trail.step(0).left && !trail.step(1).left);
    expect(trail.step(0).z > 0.0f && trail.step(1).z < 0.0f);
    expect(std::abs(std::hypot(trail.step(0).dx, trail.step(0).dz) - 1.0f) < 1e-6f);
    expect(std::abs(trail.step(0).weather + 0.75f) < 1e-6f && trail.step(0).unused == 0.0f);
    contact::Upload staged;
    trail.stage(centre, 0, 2.0f, staged);
    expect(staged.meta[0] == 2 && staged.meta[1] == 2.0f);
    expect(staged.steps[0].pointTime[0] == trail.step(0).x);
    expect(staged.steps[0].pointTime[3] == trail.step(0).time);
    expect(staged.steps[0].directionWeather[2] == trail.step(0).weather);
    expect(std::abs(staged.bounds[0] - (0.45f - contact::boundsMargin)) < 1e-6f);
    expect(std::abs(staged.bounds[2] - (0.90f + contact::boundsMargin)) < 1e-6f);

    const auto count = trail.size();
    expect(!trail.advance(centre + 0.5f, 0, 0, 1.0f, 0, true, true));
    expect(!trail.advance(centre + 1.0f, 0, 0, 1.0f, 0, false, false));
    expect(!trail.advance(centre + 1.5f, 0, 0, 1.0f, 0, true, false));
    expect(trail.size() == count);
    trail.stage(10000, 10000, 3.0f, staged);
    expect(staged.meta[0] == 0 && staged.bounds == std::array<float,4>{});

    contact::Trail ring;
    ring.seed(0, 0, 0, 1, 0, 4.0f, 0.4f, contact::ringCapacity + 40);
    expect(ring.size() == contact::ringCapacity);
    ring.stage(86, 0, 4.0f, staged);
    expect(staged.meta[0] == contact::frameCapacity);
    contact::Trail first, second;
    first.seed(1, 2, 3, 0, 1, 5.0f, -0.5f, 18);
    second.seed(1, 2, 3, 0, 1, 5.0f, -0.5f, 18);
    contact::Upload a, b;
    first.stage(1, 3, 5.0f, a);
    second.stage(1, 3, 5.0f, b);
    expect(a.meta[0] == 18 && std::memcmp(&a, &b, sizeof(a)) == 0);

    // Clear weather still records contacts with the live session time; the
    // archive must not depend on precipitation being enabled.
    contact::Trail dryTrail;
    expect(!dryTrail.advance(0, 0, 0, 2.0f, 0.0f, true, false));
    expect(dryTrail.advance(0.5f, 0, 0, 2.25f, 0.0f, true, false));
    expect(dryTrail.size() == 1 && dryTrail.step(0).weather == 0.0f);
    expect(std::abs(dryTrail.step(0).time - 2.25f) < 1e-6f);
    contact::Upload dry;
    dryTrail.stage(0, 0, 2.5f, dry);
    expect(dry.meta[0] == 1 && dry.meta[1] == 2.5f);
    expect(std::abs(dry.steps[0].pointTime[3] - 2.25f) < 1e-6f);

    // Airborne samples reset the trail and must not bridge takeoff to landing.
    contact::Trail airborne;
    expect(!airborne.advance(0, 0, 0, 0.0f, -0.5f, true, false));
    expect(!airborne.advance(0.1f, 0, 0, 0.1f, -0.5f, true, true));
    expect(!airborne.advance(0.2f, 0, 0, 0.2f, -0.5f, true, false));
    expect(airborne.size() == 0);
    expect(airborne.advance(1.0f, 0, 0, 0.3f, -0.5f, true, false));
    expect(airborne.size() == 1 && std::abs(airborne.step(0).x - 0.65f) < 1e-5f);
    std::cout << "Settings, degree FOV, weather packing, flight-speed scroll, movement, absolute walking support/jump motion and contact trail pass\n";
}
