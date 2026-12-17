#include <vulkan/vulkan.h>
#define GLFW_INCLUDE_NONE
#include <GLFW/glfw3.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstring>
#include <fstream>
#include <iostream>
#include <limits>
#include <numbers>
#include <optional>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>
#include "terrain-chunks.hpp"
#include "contact-trail.hpp"
#include "hud.hpp"
#include "settings.hpp"
#include "walk-motion.hpp"
#include "tree-mesh.hpp"
#include "models.hpp"
#include "shaders.hpp"

extern "C" const unsigned char kyzen_material_texels[];
extern "C" const unsigned char kyzen_model_blob[];
extern "C" const unsigned char kyzen_model_blob_end[];

namespace {
using Clock = std::chrono::steady_clock;
void check(VkResult result, const char* operation) {
    if (result != VK_SUCCESS) throw std::runtime_error(std::string(operation) + ": VkResult " + std::to_string(result));
}
#define VK_CHECK(expr) check((expr), #expr)

struct Vec3 { float x, y, z; };
Vec3 operator+(Vec3 a, Vec3 b) { return {a.x+b.x,a.y+b.y,a.z+b.z}; }
Vec3 cross(Vec3 a, Vec3 b) { return {a.y*b.z-a.z*b.y, a.z*b.x-a.x*b.z, a.x*b.y-a.y*b.x}; }
struct View { std::array<float, 4> eye, right, up, forward, world, scene, terrain, sun; };
static_assert(sizeof(View) == 128);
std::array<float, 4> pack(Vec3 v, float w) { return {v.x,v.y,v.z,w}; }

struct Options {
    int width = 1280, height = 720, benchmark = 0, gpu = -1;
    bool vsync = false, captureMenu = false, headless = false, profile = false, walk = false, footsteps = false;
    bool weatherExplicit = false;
    std::optional<bool> hud;
    settings::Values config;
    std::vector<std::string_view> menuActions;
    std::string capture;
    std::optional<std::array<float,5>> captureView;
    std::optional<float> phase, captureTime;
    bool offscreen() const { return headless || !capture.empty(); }
};
struct Buffer { VkBuffer handle{}; VkDeviceMemory memory{}; };
enum class Timing { None, Hud, Benchmark };
// Per-frame-slot screen-space displaced-terrain (SSDM) capture targets:
// same sRGB colour as the main target, RGBA8 biome weights and an exact
// D32 depth copy. `sampled` tracks whether the images currently sit in
// SHADER_READ_ONLY_OPTIMAL (after a capture) so the next capture pass can
// name the correct old layout; false means UNDEFINED (never used, or just
// transitioned to attachments).
struct SsdmTarget {
    VkImage color{}, weights{}, depth{};
    VkDeviceMemory colorMemory{}, weightsMemory{}, depthMemory{};
    VkImageView colorView{}, weightsView{}, depthView{};
    VkDescriptorSet set{}; // Allocated once per slot from ssdmPool; survives target recreation.
    VkExtent2D extent{};
    VkFormat colorFormat = VK_FORMAT_UNDEFINED;
    bool ready{}, sampled{};
};
struct Frame {
    VkCommandBuffer cmd{};
    VkSemaphore acquire{};
    VkFence fence{};
    Timing timing{};
    std::array<uint64_t, 2> overlayVersion{};
    Buffer grass;
    Buffer chunks;
    VkDescriptorSet grassSet{}, walkSet{}, contactSet{};
    Buffer groundProbe, contact;
    SsdmTarget ssdm;
    bool ssdmUsed{}; // Pass order used by the last recording; selects the profiling interval map.
    void* contactMapped{};
    const float* groundRead{};
    uint32_t groundRequest{};
    float probeX{}, probeZ{};
};
struct SwapImage {
    VkImageView color{};
    VkImage depth{};
    VkDeviceMemory depthMemory{};
    VkImageView depthView{};
    VkSemaphore complete{}; // Reuse only after the corresponding image is reacquired.
};

class App {
    GLFWwindow* window{};
    VkInstance instance{};
    VkSurfaceKHR surface{};
    VkPhysicalDevice physical{};
    VkPhysicalDeviceProperties properties{};
    VkPhysicalDeviceMemoryProperties memory{};
    uint32_t family{}, timestampBits{};
    VkDevice device{};
    VkQueue queue{};
    VkCommandPool pool{};
    VkQueryPool queries{};
    VkPipelineLayout layout{}, computeLayout{};
    VkDescriptorSetLayout grassLayout{}, contactLayout{};
    VkDescriptorPool grassPool{}, walkPool{}, contactPool{};
    VkPipeline walkProbe{};
    VkDescriptorSetLayout materialLayout{};
    VkDescriptorPool materialPool{};
    VkDescriptorSet materialSet{};
    VkImage materialImage{};
    VkDeviceMemory materialMemory{};
    VkImageView materialView{};
    VkSampler materialSampler{};
    Buffer modelVertices, modelIndices;
    VkImage modelImage{};       // 256x256/9: bark + true-colour (kind 0/2)
    VkDeviceMemory modelMemory{};
    VkImageView modelView{};
    VkSampler modelSampler{};
    VkImage modelHiImage{};     // 512x512/10: grayscale foliage (kind 1)
    VkDeviceMemory modelHiMemory{};
    VkImageView modelHiView{};
    VkSampler modelHiSampler{};
    bool anisotropic{};
    bool drawIndirectFirstInstance{}, multiDrawIndirect{};
    VkPipeline pipeline{}, wetPipeline{}, hudPipeline{}, oceanPipeline{}, inlandPipeline{}, skyPipeline{}, cloudPipeline{}, weatherPipeline{}, grassPipeline{}, grassPlace{};
    VkPipeline treePipeline{}, treeCards{}, groveCards{}, forestPlace{}, canopy{}, wetCanopy{}, modelPipeline{};
    VkPipeline ssdmTerrainPipeline{}, ssdmWetTerrainPipeline{}, ssdmPipeline{}, ssdmCopyPipeline{};
    VkDescriptorSetLayout ssdmSetLayout{};
    VkDescriptorPool ssdmPool{};
    VkSampler ssdmSampler{};
    VkPipelineLayout ssdmPipelineLayout{}; // layout (sets 0-2 + push) plus SSDM set 3.
    bool ssdmSupported{}; // Probed for the currently chosen colour format in setColorFormat().
    VkExtent2D ssdmUnsupportedExtent{}; // Last extent rejected by the per-target probe; rechecked on any resize.
    // Mirror vegetation-roots.glsl; the indirect header and three vec4s per root
    // obey std430 alignment. Every invocation emits at most one instance.
    static constexpr uint32_t grassCells = 3 * 64 * 64, treeCells = 192 * 192, meshCapacity = 4096;
    static_assert(55*55 < meshCapacity); // 143 m maximum mesh radius on 5.5 m sites
    static constexpr float groveSpacing = 40.0f, groveOuterSpacing = 100.0f;
    static constexpr float maxGroveReach = 3440.0f, maxGroveOuterReach = 6000.0f;
    static_assert(176*176 < treeCells); // upper bound including the dispatch guard cell
    // Mirror the compute maximum grid sides: 2*(ceil(reachMax/spacing)+1).
    // The compute pass uses these fixed guard blocks so projection-dependent
    // live sides cannot shift one tier's ids into the other. Both tiers append
    // into one packed grove list; 174² + 122² = 45,160 is the exact maximum
    // number of grove invocations that can append a root.
    static constexpr uint32_t groveInnerSide =
        2u*(static_cast<uint32_t>(maxGroveReach/groveSpacing)+1u);
    static constexpr uint32_t groveOuterSide =
        2u*(static_cast<uint32_t>(maxGroveOuterReach/groveOuterSpacing)+1u);
    static constexpr uint32_t groveInnerCells = groveInnerSide*groveInnerSide;
    static constexpr uint32_t groveOuterCells = groveOuterSide*groveOuterSide;
    static constexpr uint32_t groveCardCapacity = 49152u;
    static_assert(groveInnerSide == 174u && groveOuterSide == 122u);
    static_assert(groveInnerCells == 30276u && groveOuterCells == 14884u);
    static_assert(groveInnerCells + groveOuterCells <= groveCardCapacity);
    static constexpr VkDeviceSize drawStride = sizeof(VkDrawIndirectCommand);
    static_assert(drawStride == 16);
    static constexpr VkDeviceSize treeDrawOffset = drawStride, cardDrawOffset = 3 * drawStride, groveDrawOffset = 4 * drawStride;
    static constexpr uint32_t groveCardBase = grassCells + meshCapacity + treeCells;
    static_assert(groveCardBase == 53248);
    static_assert(groveCardBase + groveCardCapacity == 102400);
    static constexpr uint32_t modelBase = groveCardBase + groveCardCapacity;
    static_assert(modelBase == 102400);
    static constexpr uint32_t modelHdrPad = (4u - ((20u + 5u * modelMesh::variantCount) % 4u)) % 4u;
    static_assert(modelMesh::vertexStride == 52);
    static constexpr VkDeviceSize vegetationHeaderBytes =
        5 * drawStride + 5 * modelMesh::variantCount * sizeof(uint32_t) + modelHdrPad * sizeof(uint32_t);
    static_assert(modelMesh::variantCount == 15u && modelHdrPad == 1u);
    static_assert(vegetationHeaderBytes % 16 == 0 && vegetationHeaderBytes == 384);
    static constexpr VkDeviceSize modelDrawOffset = 5 * drawStride;
    static constexpr VkDeviceSize grassBytes = vegetationHeaderBytes +
        (modelBase + modelMesh::totalCapacity) * (12 * sizeof(float));
    uint32_t treeFirstIndex{};
    std::vector<chunks::Leaf> terrainChunks, canopyChunks;
    std::vector<chunks::Instance> chunkInstances;
    uint32_t terrainTriangleCount{}, terrainDrawCount{};
    VkSwapchainKHR swapchain{};
    VkFormat colorFormat = VK_FORMAT_UNDEFINED;
    VkExtent2D extent{};
    VkPresentModeKHR presentMode{};
    std::vector<SwapImage> images;
    std::array<Frame, 2> frames{};
    std::array<VkDeviceMemory, 2> offscreenMemory{};
    size_t slot{};
    Buffer indices, upload, hudBuffer, readback;
    SwapImage captureTarget;
    VkImage captureColor{};
    VkDeviceMemory captureMemory{};
    void* hudMapped{};
    static constexpr VkDeviceSize hudStride = sizeof(hud::Glyph) * hud::capacity;
    Options options;
    Vec3 position{0, 95, -100};
    float yaw = 0.24f, pitch = -0.08f, sceneTime{};
    hud::Overlay overlay;
    settings::Menu menu;
    bool hudDirty = true;
    float contentScale = 1.0f;
    Clock::time_point hudTick{};
    uint64_t hudFrames{}, hudGpuCount{};
    double hudGpuSum{};
    bool captured{}, resized{}, walking{};
    contact::Trail contacts;
    uint32_t stagedContacts{}, stagedRainContacts{}, walkGeneration = 1;
    // Keep in sync with weatherSplashLife and weatherSplashInstanceCount in
    // native/shaders/weather-impacts.glsl.
    static constexpr float weatherSplashLife = 0.40f;
    WalkMotion walk;
    double mouseX{}, mouseY{}, speedWheel{};
    static constexpr uint32_t queryStride = 12; // 0 start, 1 end, 2 placement, 3/4 terrain end/start, 5 tree meshes, 6 cards, 7 groves, 8 canopy, 9/10 relief start/end, 11 grass+water end
    std::vector<double> gpuTimes, recordTimes;
    std::array<std::vector<double>, 9> passTimes;

    bool showHud() const { return options.config[settings::Hud] != 0; }
    bool oceanEnabled() const { return options.config[settings::Ocean] != 0; }
    // SSDM is a Relief-tier (Materials == 2) feature behind its own final
    // live toggle, so A/B comparison never disturbs the other tiers.
    bool ssdmWanted() const {
        return ssdmSupported && options.config[settings::Ssdm] != 0 && options.config[settings::Materials] == 2;
    }
    bool inlandEnabled() const { return options.config[settings::Inland] != 0; }
    bool weatherEnabled() const { return options.config[settings::Weather] != 0; }
    uint32_t weatherParticles() const {
        static constexpr uint32_t limit = 1600, splashSlots = 128;
        const uint32_t particles = static_cast<uint32_t>(std::abs(options.config[settings::Weather])) * limit / 100;
        // Splash instances are appended after the ordinary precipitation, not
        // borrowed from its front. weather.vert reconstructs this same 1600
        // multiplier and starts splash slots at the ordinary budget, so an
        // ordinary particle keeps its index and hash whether or not footsteps
        // are present. Add the block only when the uploaded trail contains a
        // matching recent rainy stamp; the shader applies the same per-stamp
        // gate. This deliberately does not require a large particle budget, so
        // light rain shows splashes too.
        if (options.config[settings::Weather] < 0 && stagedRainContacts)
            return particles + splashSlots;
        return particles;
    }
    bool menuAvailable() const { return window ? !options.benchmark : options.captureMenu || !options.menuActions.empty(); }
    // Only a real window can toggle settings after startup, so offscreen menu
    // captures must not prebuild every pipeline just because the overlay exists.
    bool menuPrebuilds() const { return window && menuAvailable(); }
    struct PanelBox { float scale, x, y; };
    PanelBox panelBox(float w, float h, bool right) const {
        const float scale = std::min({contentScale, extent.width / (w + 24), extent.height / (h + 24)});
        return {scale, right ? extent.width - (w + 12)*scale : 12*scale, 12*scale};
    }
    void releaseMouse() {
        if (!captured) return;
        captured = false;
        glfwSetInputMode(window, GLFW_CURSOR, GLFW_CURSOR_NORMAL);
    }
    void settingsAction(std::string_view action) {
        const auto before = options.config.data;
        menu.action(action, options.config);
        if (options.config.data != before) hudDirty = true;
    }
    std::optional<std::array<float,2>> settingsPoint(double x, double y) const {
        if (captured || !extent.width || !extent.height || resized) return std::nullopt;
        int w{}, h{};
        glfwGetWindowSize(window, &w, &h);
        if (!w || !h) return std::nullopt;
        const auto box = panelBox(menu.w(), menu.h(), true);
        return std::array{(float(x)*extent.width/w - box.x)/box.scale, (float(y)*extent.height/h - box.y)/box.scale};
    }
    void settingsClick() {
        double x{}, y{};
        glfwGetCursorPos(window, &x, &y);
        const auto p = settingsPoint(x, y);
        if (!p) return;
        const auto before = options.config.data;
        if (menu.click((*p)[0], (*p)[1], options.config)) {
            if (options.config.data != before) hudDirty = true;
            return;
        }
        if (menu.open) { settingsAction("toggle"); return; }
        captured = true;
        glfwSetInputMode(window, GLFW_CURSOR, GLFW_CURSOR_DISABLED);
        glfwGetCursorPos(window, &mouseX, &mouseY);
    }
    const char* presentName() const {
        if (!window) return "OFFSCREEN";
        return presentMode == VK_PRESENT_MODE_IMMEDIATE_KHR ? "IMMEDIATE" :
            presentMode == VK_PRESENT_MODE_MAILBOX_KHR ? "MAILBOX" : "FIFO";
    }

    uint32_t memoryType(uint32_t bits, VkMemoryPropertyFlags flags) const {
        for (uint32_t i = 0; i < memory.memoryTypeCount; i++)
            if ((bits & (1u << i)) && (memory.memoryTypes[i].propertyFlags & flags) == flags) return i;
        throw std::runtime_error("No compatible Vulkan memory type");
    }
    VkDeviceMemory allocate(VkMemoryRequirements requirements, VkMemoryPropertyFlags flags) const {
        VkMemoryAllocateInfo info{VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO};
        info.allocationSize = requirements.size;
        info.memoryTypeIndex = memoryType(requirements.memoryTypeBits, flags);
        VkDeviceMemory handle{};
        VK_CHECK(vkAllocateMemory(device, &info, nullptr, &handle));
        return handle;
    }
    void makeBuffer(Buffer& buffer, VkDeviceSize size, VkBufferUsageFlags usage, VkMemoryPropertyFlags flags) {
        VkBufferCreateInfo info{VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO};
        info.size = size;
        info.usage = usage;
        VK_CHECK(vkCreateBuffer(device, &info, nullptr, &buffer.handle));
        VkMemoryRequirements requirements{};
        vkGetBufferMemoryRequirements(device, buffer.handle, &requirements);
        buffer.memory = allocate(requirements, flags);
        VK_CHECK(vkBindBufferMemory(device, buffer.handle, buffer.memory, 0));
    }
    void destroyBuffer(Buffer& buffer) const {
        vkDestroyBuffer(device, buffer.handle, nullptr);
        vkFreeMemory(device, buffer.memory, nullptr);
        buffer = {};
    }
    static VkImageSubresourceRange range(VkImageAspectFlags aspect) { return {aspect, 0, 1, 0, 1}; }
    VkImageView viewOf(VkImage image, VkFormat format, VkImageAspectFlags aspect) const {
        VkImageViewCreateInfo info{VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO};
        info.image = image;
        info.viewType = VK_IMAGE_VIEW_TYPE_2D;
        info.format = format;
        info.subresourceRange = range(aspect);
        VkImageView result{};
        VK_CHECK(vkCreateImageView(device, &info, nullptr, &result));
        return result;
    }
    VkSemaphore semaphore() const {
        VkSemaphoreCreateInfo info{VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO};
        VkSemaphore result{};
        VK_CHECK(vkCreateSemaphore(device, &info, nullptr, &result));
        return result;
    }
    void initWindow() {
        glfwSetErrorCallback([](int, const char* message) { std::cerr << "GLFW: " << message << '\n'; });
        if (!glfwInit() || !glfwVulkanSupported()) throw std::runtime_error("A desktop session and Vulkan loader are required");
        glfwWindowHint(GLFW_CLIENT_API, GLFW_NO_API);
        window = glfwCreateWindow(options.width, options.height, "Kyzen Native — Vulkan", nullptr, nullptr);
        if (!window) throw std::runtime_error("Could not open the Kyzen window");
        glfwSetWindowUserPointer(window, this);
        glfwSetFramebufferSizeCallback(window, [](GLFWwindow* w, int, int) {
            static_cast<App*>(glfwGetWindowUserPointer(w))->resized = true;
        });
        glfwSetKeyCallback(window, [](GLFWwindow* w, int key, int, int action, int) {
            auto& app = *static_cast<App*>(glfwGetWindowUserPointer(w));
            if (app.options.benchmark || action == GLFW_RELEASE) return;
            if ((key == GLFW_KEY_F3 || key == GLFW_KEY_H) && action == GLFW_PRESS) {
                app.options.config.set(settings::Hud, !app.showHud());
                app.menu.dirty = app.hudDirty = true;
            } else if (key == GLFW_KEY_F && action == GLFW_PRESS && !app.menu.open) {
                app.walking = !app.walking;
                // Invalidate any probe submitted for the old mode. The first
                // support sample of the new walking session snaps the eye.
                app.walk.reset();
                ++app.walkGeneration;
                app.hudDirty = true;
            } else if (key == GLFW_KEY_TAB && action == GLFW_PRESS) {
                app.releaseMouse();
                app.settingsAction("toggle");
            } else if (key == GLFW_KEY_ESCAPE && action == GLFW_PRESS) {
                if (app.menu.open) app.settingsAction("toggle");
                app.releaseMouse();
            } else if (app.menu.open) {
                if (key == GLFW_KEY_UP) app.settingsAction("up");
                if (key == GLFW_KEY_DOWN) app.settingsAction("down");
                if (key == GLFW_KEY_LEFT) app.settingsAction("left");
                if (key == GLFW_KEY_RIGHT) app.settingsAction("right");
            }
        });
        glfwSetMouseButtonCallback(window, [](GLFWwindow* w, int button, int action, int) {
            auto& app = *static_cast<App*>(glfwGetWindowUserPointer(w));
            if (app.options.benchmark || button != GLFW_MOUSE_BUTTON_LEFT) return;
            if (action == GLFW_PRESS) app.settingsClick();
            else app.menu.dragging = -1;
        });
        glfwSetCursorPosCallback(window, [](GLFWwindow* w, double x, double y) {
            auto& app = *static_cast<App*>(glfwGetWindowUserPointer(w));
            if (app.menu.dragging < 0) return;
            if (auto p = app.settingsPoint(x, y)) {
                const auto before = app.options.config.data;
                app.menu.slide((*p)[0], app.options.config);
                if (app.options.config.data != before) app.hudDirty = true;
            }
        });
        glfwSetScrollCallback(window, [](GLFWwindow* w, double, double y) {
            auto& app = *static_cast<App*>(glfwGetWindowUserPointer(w));
            if (!app.options.benchmark && !app.walking && !app.menu.open) app.scrollSpeed(y);
        });
        glfwSetWindowContentScaleCallback(window, [](GLFWwindow* w, float x, float y) {
            static_cast<App*>(glfwGetWindowUserPointer(w))->contentScale = std::max(x, y);
        });
        float scaleX{}, scaleY{};
        glfwGetWindowContentScale(window, &scaleX, &scaleY);
        contentScale = std::max(scaleX, scaleY);
    }
    void initDevice() {
        uint32_t extensions{};
        const char** names = nullptr;
        if (!options.offscreen()) {
            initWindow();
            names = glfwGetRequiredInstanceExtensions(&extensions);
            if (!names) throw std::runtime_error("No Vulkan window-system extensions");
        }
        VkApplicationInfo app{VK_STRUCTURE_TYPE_APPLICATION_INFO};
        app.pApplicationName = "Kyzen Native";
        app.apiVersion = VK_API_VERSION_1_3;
        VkInstanceCreateInfo create{VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO};
        create.pApplicationInfo = &app;
        create.enabledExtensionCount = extensions;
        create.ppEnabledExtensionNames = names;
        VK_CHECK(vkCreateInstance(&create, nullptr, &instance));
        if (window) VK_CHECK(glfwCreateWindowSurface(instance, window, nullptr, &surface));
        uint32_t count{};
        VK_CHECK(vkEnumeratePhysicalDevices(instance, &count, nullptr));
        std::vector<VkPhysicalDevice> devices(count);
        VK_CHECK(vkEnumeratePhysicalDevices(instance, &count, devices.data()));
        int best = -1;
        for (uint32_t i = 0; i < count; ++i) {
            auto candidate = devices[i];
            VkPhysicalDeviceProperties props{};
            vkGetPhysicalDeviceProperties(candidate, &props);
            std::cout << "GPU " << i << ": " << props.deviceName << '\n';
            if (options.gpu >= 0 && i != static_cast<uint32_t>(options.gpu)) continue;
            if (props.apiVersion < VK_API_VERSION_1_3) continue;
            VkPhysicalDeviceVulkan13Features f13{VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_3_FEATURES};
            VkPhysicalDeviceFeatures2 features{VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2};
            features.pNext = &f13;
            vkGetPhysicalDeviceFeatures2(candidate, &features);
            if (!f13.dynamicRendering || !f13.synchronization2) continue;
            uint32_t n{};
            if (surface) {
                VK_CHECK(vkEnumerateDeviceExtensionProperties(candidate, nullptr, &n, nullptr));
                std::vector<VkExtensionProperties> ext(n);
                VK_CHECK(vkEnumerateDeviceExtensionProperties(candidate, nullptr, &n, ext.data()));
                if (std::none_of(ext.begin(), ext.end(), [](const auto& e) {
                    return std::strcmp(e.extensionName, VK_KHR_SWAPCHAIN_EXTENSION_NAME) == 0;
                })) continue;
            }
            vkGetPhysicalDeviceQueueFamilyProperties(candidate, &n, nullptr);
            std::vector<VkQueueFamilyProperties> families(n);
            vkGetPhysicalDeviceQueueFamilyProperties(candidate, &n, families.data());
            for (uint32_t j = 0; j < n; j++) {
                VkBool32 present = VK_TRUE;
                if (surface) VK_CHECK(vkGetPhysicalDeviceSurfaceSupportKHR(candidate, j, surface, &present));
                constexpr VkQueueFlags needed = VK_QUEUE_GRAPHICS_BIT | VK_QUEUE_COMPUTE_BIT;
                if (!present || (families[j].queueFlags & needed) != needed) continue;
                const int score = props.deviceType == VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU ? 3 :
                    props.deviceType == VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU ? 2 : 1;
                if (score > best) {
                    properties = props; physical = candidate; family = j;
                    timestampBits = families[j].timestampValidBits; best = score;
                }
                break;
            }
        }
        if (!physical) throw std::runtime_error("No suitable Vulkan 1.3 graphics device");
        vkGetPhysicalDeviceMemoryProperties(physical, &memory);
        std::cout << "Using " << properties.deviceName << '\n';
        const float priority = 1;
        VkDeviceQueueCreateInfo queueInfo{VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO};
        queueInfo.queueFamilyIndex = family;
        queueInfo.queueCount = 1;
        queueInfo.pQueuePriorities = &priority;
        VkPhysicalDeviceVulkan13Features f13{VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_3_FEATURES};
        f13.dynamicRendering = f13.synchronization2 = VK_TRUE;
        const char* extension = VK_KHR_SWAPCHAIN_EXTENSION_NAME;
        VkDeviceCreateInfo info{VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO};
        info.pNext = &f13;
        info.queueCreateInfoCount = 1;
        info.pQueueCreateInfos = &queueInfo;
        VkPhysicalDeviceFeatures supported{}, enabled{};
        vkGetPhysicalDeviceFeatures(physical, &supported);
        anisotropic = supported.samplerAnisotropy;
        enabled.samplerAnisotropy = anisotropic;
        drawIndirectFirstInstance = supported.drawIndirectFirstInstance;
        multiDrawIndirect = supported.multiDrawIndirect;
        enabled.drawIndirectFirstInstance = drawIndirectFirstInstance;
        enabled.multiDrawIndirect = multiDrawIndirect;
        info.pEnabledFeatures = &enabled;
        if (surface) {
            info.enabledExtensionCount = 1;
            info.ppEnabledExtensionNames = &extension;
        }
        VK_CHECK(vkCreateDevice(physical, &info, nullptr, &device));
        vkGetDeviceQueue(device, family, 0, &queue);
        VkCommandPoolCreateInfo poolInfo{VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO};
        poolInfo.flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT;
        poolInfo.queueFamilyIndex = family;
        VK_CHECK(vkCreateCommandPool(device, &poolInfo, nullptr, &pool));
        VkCommandBufferAllocateInfo commandInfo{VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO};
        commandInfo.commandPool = pool;
        commandInfo.level = VK_COMMAND_BUFFER_LEVEL_PRIMARY;
        commandInfo.commandBufferCount = 1;
        for (auto& frame : frames) {
            VK_CHECK(vkAllocateCommandBuffers(device, &commandInfo, &frame.cmd));
            if (surface) frame.acquire = semaphore();
            VkFenceCreateInfo fenceInfo{VK_STRUCTURE_TYPE_FENCE_CREATE_INFO};
            fenceInfo.flags = VK_FENCE_CREATE_SIGNALED_BIT;
            VK_CHECK(vkCreateFence(device, &fenceInfo, nullptr, &frame.fence));
        }
        if (timestampBits) {
            VkQueryPoolCreateInfo queryInfo{VK_STRUCTURE_TYPE_QUERY_POOL_CREATE_INFO};
            queryInfo.queryType = VK_QUERY_TYPE_TIMESTAMP;
            queryInfo.queryCount = queryStride * frames.size();
            VK_CHECK(vkCreateQueryPool(device, &queryInfo, nullptr, &queries));
        }
        VkDescriptorSetLayoutBinding roots{0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1,
            VK_SHADER_STAGE_COMPUTE_BIT | VK_SHADER_STAGE_VERTEX_BIT, nullptr};
        VkDescriptorSetLayoutCreateInfo sets{VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO};
        sets.bindingCount = 1;
        sets.pBindings = &roots;
        VK_CHECK(vkCreateDescriptorSetLayout(device, &sets, nullptr, &grassLayout));
        const std::array textures{
            VkDescriptorSetLayoutBinding{0, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1,
                VK_SHADER_STAGE_FRAGMENT_BIT, nullptr},
            VkDescriptorSetLayoutBinding{1, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1,
                VK_SHADER_STAGE_FRAGMENT_BIT, nullptr},
            VkDescriptorSetLayoutBinding{2, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1,
                VK_SHADER_STAGE_FRAGMENT_BIT, nullptr}};
        sets.bindingCount = static_cast<uint32_t>(textures.size());
        sets.pBindings = textures.data();
        VK_CHECK(vkCreateDescriptorSetLayout(device, &sets, nullptr, &materialLayout));
        VkDescriptorSetLayoutBinding contact{0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1,
            VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, nullptr};
        sets.bindingCount = 1;
        sets.pBindings = &contact;
        VK_CHECK(vkCreateDescriptorSetLayout(device, &sets, nullptr, &contactLayout));
        // SSDM set 3 (frozen contract): nearest/clamp sampled terrain colour
        // (fragment), biome weights (vertex+fragment) and the exact D32
        // capture depth as a sampled image (vertex+fragment).
        const std::array ssdmBindings{
            VkDescriptorSetLayoutBinding{0, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1,
                VK_SHADER_STAGE_FRAGMENT_BIT, nullptr},
            VkDescriptorSetLayoutBinding{1, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1,
                VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, nullptr},
            VkDescriptorSetLayoutBinding{2, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1,
                VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, nullptr}};
        sets.bindingCount = static_cast<uint32_t>(ssdmBindings.size());
        sets.pBindings = ssdmBindings.data();
        VK_CHECK(vkCreateDescriptorSetLayout(device, &sets, nullptr, &ssdmSetLayout));
        VkSamplerCreateInfo nearest{VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO};
        nearest.magFilter = nearest.minFilter = VK_FILTER_NEAREST;
        nearest.addressModeU = nearest.addressModeV = nearest.addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
        VK_CHECK(vkCreateSampler(device, &nearest, nullptr, &ssdmSampler));
        const VkDescriptorPoolSize ssdmPoolSize{VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER,
            static_cast<uint32_t>(3 * frames.size())};
        VkDescriptorPoolCreateInfo ssdmPoolInfo{VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO};
        ssdmPoolInfo.maxSets = static_cast<uint32_t>(frames.size());
        ssdmPoolInfo.poolSizeCount = 1;
        ssdmPoolInfo.pPoolSizes = &ssdmPoolSize;
        VK_CHECK(vkCreateDescriptorPool(device, &ssdmPoolInfo, nullptr, &ssdmPool));
        VkPushConstantRange push{VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(View)};
        VkPipelineLayoutCreateInfo layoutInfo{VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO};
        const std::array graphicSets{grassLayout,materialLayout,contactLayout};
        layoutInfo.setLayoutCount = graphicSets.size();
        layoutInfo.pSetLayouts = graphicSets.data();
        layoutInfo.pushConstantRangeCount = 1;
        layoutInfo.pPushConstantRanges = &push;
        VK_CHECK(vkCreatePipelineLayout(device, &layoutInfo, nullptr, &layout));
        // Same sets 0-2 and push range as `layout`, plus SSDM set 3, so the
        // copy/displacement shaders see the identical View ABI at set 0.
        const std::array ssdmSets{grassLayout,materialLayout,contactLayout,ssdmSetLayout};
        layoutInfo.setLayoutCount = ssdmSets.size();
        layoutInfo.pSetLayouts = ssdmSets.data();
        VK_CHECK(vkCreatePipelineLayout(device, &layoutInfo, nullptr, &ssdmPipelineLayout));
        layoutInfo.setLayoutCount = 1;
        layoutInfo.pSetLayouts = &grassLayout;
        push.stageFlags = VK_SHADER_STAGE_COMPUTE_BIT;
        VK_CHECK(vkCreatePipelineLayout(device, &layoutInfo, nullptr, &computeLayout));
    }
    void makeMaterials() {
        constexpr uint32_t side = 256, levels = 9, layers = 8;
        constexpr VkFormat format = VK_FORMAT_R8G8B8A8_SRGB;
        constexpr VkDeviceSize bytes = 2796192;
        VkImageCreateInfo image{VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO};
        image.imageType = VK_IMAGE_TYPE_2D;
        image.extent = {side,side,1};
        image.mipLevels = levels;
        image.arrayLayers = layers;
        image.format = format;
        image.samples = VK_SAMPLE_COUNT_1_BIT;
        image.usage = VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_SAMPLED_BIT;
        VK_CHECK(vkCreateImage(device, &image, nullptr, &materialImage));
        VkMemoryRequirements requirements{};
        vkGetImageMemoryRequirements(device, materialImage, &requirements);
        materialMemory = allocate(requirements, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
        VK_CHECK(vkBindImageMemory(device, materialImage, materialMemory, 0));
        const VkImageSubresourceRange range{VK_IMAGE_ASPECT_COLOR_BIT,0,levels,0,layers};
        VkImageViewCreateInfo view{VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO};
        view.image = materialImage;
        view.viewType = VK_IMAGE_VIEW_TYPE_2D_ARRAY;
        view.format = format;
        view.subresourceRange = range;
        VK_CHECK(vkCreateImageView(device, &view, nullptr, &materialView));
        VkSamplerCreateInfo sampler{VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO};
        sampler.magFilter = sampler.minFilter = VK_FILTER_LINEAR;
        sampler.mipmapMode = VK_SAMPLER_MIPMAP_MODE_LINEAR;
        sampler.addressModeU = sampler.addressModeV = sampler.addressModeW = VK_SAMPLER_ADDRESS_MODE_REPEAT;
        sampler.anisotropyEnable = anisotropic;
        sampler.maxAnisotropy = anisotropic ? std::min(4.0f, properties.limits.maxSamplerAnisotropy) : 1.0f;
        sampler.maxLod = float(levels-1);
        VK_CHECK(vkCreateSampler(device, &sampler, nullptr, &materialSampler));
        const VkDescriptorPoolSize poolSize{VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER,3};
        VkDescriptorPoolCreateInfo poolInfo{VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO};
        poolInfo.maxSets = poolInfo.poolSizeCount = 1;
        poolInfo.pPoolSizes = &poolSize;
        VK_CHECK(vkCreateDescriptorPool(device, &poolInfo, nullptr, &materialPool));
        VkDescriptorSetAllocateInfo setInfo{VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO};
        setInfo.descriptorPool = materialPool;
        setInfo.descriptorSetCount = 1;
        setInfo.pSetLayouts = &materialLayout;
        VK_CHECK(vkAllocateDescriptorSets(device, &setInfo, &materialSet));
        const VkDescriptorImageInfo descriptor{materialSampler,materialView,VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL};
        VkWriteDescriptorSet write{VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET};
        write.dstSet = materialSet;
        write.descriptorCount = 1;
        write.descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
        write.pImageInfo = &descriptor;
        vkUpdateDescriptorSets(device, 1, &write, 0, nullptr);

        makeBuffer(upload, bytes, VK_BUFFER_USAGE_TRANSFER_SRC_BIT, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
        void* mapped{};
        VK_CHECK(vkMapMemory(device, upload.memory, 0, bytes, 0, &mapped));
        std::memcpy(mapped, kyzen_material_texels, bytes);
        vkUnmapMemory(device, upload.memory);
        std::array<VkBufferImageCopy,layers*levels> regions{};
        VkDeviceSize offset{};
        for (uint32_t layer = 0; layer < layers; ++layer) for (uint32_t mip = 0; mip < levels; ++mip) {
            const uint32_t size = side >> mip;
            auto& region = regions[layer*levels+mip];
            region.bufferOffset = offset;
            region.imageSubresource = {VK_IMAGE_ASPECT_COLOR_BIT,mip,layer,1};
            region.imageExtent = {size,size,1};
            offset += size*size*4;
        }
        auto cmd = frames.front().cmd;
        VkCommandBufferBeginInfo begin{VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO};
        begin.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
        VK_CHECK(vkResetCommandBuffer(cmd, 0));
        VK_CHECK(vkBeginCommandBuffer(cmd, &begin));
        auto toCopy = barrier(materialImage,VK_IMAGE_ASPECT_COLOR_BIT,VK_IMAGE_LAYOUT_UNDEFINED,VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
        toCopy.subresourceRange = range;
        toCopy.dstStageMask = VK_PIPELINE_STAGE_2_COPY_BIT;
        toCopy.dstAccessMask = VK_ACCESS_2_TRANSFER_WRITE_BIT;
        transition(cmd, std::span(&toCopy,1));
        vkCmdCopyBufferToImage(cmd, upload.handle, materialImage, toCopy.newLayout, regions.size(), regions.data());
        auto toSample = barrier(materialImage,VK_IMAGE_ASPECT_COLOR_BIT,toCopy.newLayout,VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
        toSample.subresourceRange = range;
        toSample.srcStageMask = VK_PIPELINE_STAGE_2_COPY_BIT;
        toSample.srcAccessMask = VK_ACCESS_2_TRANSFER_WRITE_BIT;
        toSample.dstStageMask = VK_PIPELINE_STAGE_2_FRAGMENT_SHADER_BIT;
        toSample.dstAccessMask = VK_ACCESS_2_SHADER_SAMPLED_READ_BIT;
        transition(cmd, std::span(&toSample,1));
        VK_CHECK(vkEndCommandBuffer(cmd));
        VkSubmitInfo submit{VK_STRUCTURE_TYPE_SUBMIT_INFO};
        submit.commandBufferCount = 1;
        submit.pCommandBuffers = &cmd;
        VK_CHECK(vkQueueSubmit(queue, 1, &submit, VK_NULL_HANDLE));
        VK_CHECK(vkQueueWaitIdle(queue));
        destroyBuffer(upload);
    }
    void makeModels() {
        const size_t blobBytes = static_cast<size_t>(kyzen_model_blob_end - kyzen_model_blob);
        if (blobBytes != modelMesh::blobBytes) throw std::runtime_error("Invalid baked model blob size");
        std::array<uint32_t,16> header{};
        std::memcpy(header.data(), kyzen_model_blob, sizeof(header));
        if (header[0] != modelMesh::magic0 || header[1] != modelMesh::magic1 ||
            header[2] != modelMesh::version || header[3] != modelMesh::variantCount ||
            header[4] != modelMesh::textureLayers || header[5] != modelMesh::texSize ||
            header[6] != modelMesh::mipLevels || header[7] != modelMesh::vertexCount ||
            header[8] != modelMesh::indexCount || header[9] != modelMesh::vertexOffset ||
            header[10] != modelMesh::indexOffset || header[11] != modelMesh::textureOffset ||
            header[12] != modelMesh::blobBytes || header[13] != modelMesh::loTextureLayers ||
            header[14] != modelMesh::hiTextureLayers || header[15] != modelMesh::loTexSize)
            throw std::runtime_error("Invalid baked model blob header");
        const VkDeviceSize vertexBytes = VkDeviceSize(modelMesh::vertexCount) * modelMesh::vertexStride;
        const VkDeviceSize indexBytes = VkDeviceSize(modelMesh::indexCount) * sizeof(uint32_t);
        const VkDeviceSize textureBytes = modelMesh::blobBytes - modelMesh::textureOffset;
        makeBuffer(modelVertices, vertexBytes,
            VK_BUFFER_USAGE_VERTEX_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT,
            VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
        makeBuffer(modelIndices, indexBytes,
            VK_BUFFER_USAGE_INDEX_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT,
            VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
        constexpr VkFormat format = VK_FORMAT_R8G8B8A8_SRGB;
        // Vulkan 2D_ARRAY images need one uniform extent/mip count, so
        // blob v2 feeds two arrays driven by the per-layer table:
        // 256/9 (binding 1) and 512/10 (binding 2).
        auto makeModelImage = [&](uint32_t size, uint32_t mips, uint32_t layers,
                                  VkImage& image, VkDeviceMemory& memory,
                                  VkImageView& view, VkSampler& sampler) {
            VkImageCreateInfo info{VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO};
            info.imageType = VK_IMAGE_TYPE_2D;
            info.extent = {size, size, 1};
            info.mipLevels = mips;
            info.arrayLayers = layers;
            info.format = format;
            info.samples = VK_SAMPLE_COUNT_1_BIT;
            info.usage = VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_SAMPLED_BIT;
            VK_CHECK(vkCreateImage(device, &info, nullptr, &image));
            VkMemoryRequirements requirements{};
            vkGetImageMemoryRequirements(device, image, &requirements);
            memory = allocate(requirements, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
            VK_CHECK(vkBindImageMemory(device, image, memory, 0));
            VkImageViewCreateInfo viewInfo{VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO};
            viewInfo.image = image;
            viewInfo.viewType = VK_IMAGE_VIEW_TYPE_2D_ARRAY;
            viewInfo.format = format;
            viewInfo.subresourceRange = {VK_IMAGE_ASPECT_COLOR_BIT,0,mips,0,layers};
            VK_CHECK(vkCreateImageView(device, &viewInfo, nullptr, &view));
            VkSamplerCreateInfo samplerInfo{VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO};
            samplerInfo.magFilter = samplerInfo.minFilter = VK_FILTER_LINEAR;
            samplerInfo.mipmapMode = VK_SAMPLER_MIPMAP_MODE_LINEAR;
            samplerInfo.addressModeU = samplerInfo.addressModeV = samplerInfo.addressModeW = VK_SAMPLER_ADDRESS_MODE_REPEAT;
            samplerInfo.anisotropyEnable = anisotropic;
            samplerInfo.maxAnisotropy = anisotropic ? std::min(4.0f, properties.limits.maxSamplerAnisotropy) : 1.0f;
            samplerInfo.maxLod = float(mips - 1);
            VK_CHECK(vkCreateSampler(device, &samplerInfo, nullptr, &sampler));
        };
        makeModelImage(modelMesh::loTexSize, modelMesh::loMipLevels, modelMesh::loTextureLayers,
                       modelImage, modelMemory, modelView, modelSampler);
        makeModelImage(modelMesh::hiTexSize, modelMesh::hiMipLevels, modelMesh::hiTextureLayers,
                       modelHiImage, modelHiMemory, modelHiView, modelHiSampler);
        const std::array bindings{
            std::pair{1u, std::pair{modelSampler, modelView}},
            std::pair{2u, std::pair{modelHiSampler, modelHiView}}};
        for (auto [binding, samplerView] : bindings) {
            const VkDescriptorImageInfo descriptor{samplerView.first,samplerView.second,VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL};
            VkWriteDescriptorSet write{VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET};
            write.dstSet = materialSet;
            write.dstBinding = binding;
            write.descriptorCount = 1;
            write.descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
            write.pImageInfo = &descriptor;
            vkUpdateDescriptorSets(device, 1, &write, 0, nullptr);
        }

        makeBuffer(upload, modelMesh::blobBytes, VK_BUFFER_USAGE_TRANSFER_SRC_BIT, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
        void* mapped{};
        VK_CHECK(vkMapMemory(device, upload.memory, 0, modelMesh::blobBytes, 0, &mapped));
        std::memcpy(mapped, kyzen_model_blob, modelMesh::blobBytes);
        vkUnmapMemory(device, upload.memory);
        std::vector<VkBufferImageCopy> loRegions, hiRegions;
        VkDeviceSize checkedBytes = 0;
        for (uint32_t layer = 0; layer < modelMesh::textureLayers; ++layer) {
            const uint32_t size = modelMesh::layerSizes[layer], mips = modelMesh::layerMipLevels[layer];
            const bool hi = size == modelMesh::hiTexSize;
            if (!hi && size != modelMesh::loTexSize) throw std::runtime_error("Invalid baked model layer size");
            auto& regions = hi ? hiRegions : loRegions;
            VkDeviceSize offset = modelMesh::layerOffsets[layer];
            for (uint32_t mip = 0; mip < mips; ++mip) {
                const uint32_t mipSize = size >> mip;
                VkBufferImageCopy region{};
                region.bufferOffset = offset;
                region.imageSubresource = {VK_IMAGE_ASPECT_COLOR_BIT,mip,modelMesh::layerArrayIndices[layer],1};
                region.imageExtent = {mipSize,mipSize,1};
                regions.push_back(region);
                offset += VkDeviceSize(mipSize) * mipSize * 4;
                checkedBytes += VkDeviceSize(mipSize) * mipSize * 4;
            }
        }
        if (checkedBytes != textureBytes) throw std::runtime_error("Invalid baked model texture size");
        auto cmd = frames.front().cmd;
        VkCommandBufferBeginInfo begin{VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO};
        begin.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
        VK_CHECK(vkResetCommandBuffer(cmd, 0));
        VK_CHECK(vkBeginCommandBuffer(cmd, &begin));
        const std::array copies{
            VkBufferCopy{modelMesh::vertexOffset, 0, vertexBytes},
            VkBufferCopy{modelMesh::indexOffset, 0, indexBytes}};
        vkCmdCopyBuffer(cmd, upload.handle, modelVertices.handle, 1, &copies[0]);
        vkCmdCopyBuffer(cmd, upload.handle, modelIndices.handle, 1, &copies[1]);
        const VkImageSubresourceRange loRange{VK_IMAGE_ASPECT_COLOR_BIT,0,modelMesh::loMipLevels,0,modelMesh::loTextureLayers};
        const VkImageSubresourceRange hiRange{VK_IMAGE_ASPECT_COLOR_BIT,0,modelMesh::hiMipLevels,0,modelMesh::hiTextureLayers};
        std::array toCopy{
            barrier(modelImage,VK_IMAGE_ASPECT_COLOR_BIT,VK_IMAGE_LAYOUT_UNDEFINED,VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL),
            barrier(modelHiImage,VK_IMAGE_ASPECT_COLOR_BIT,VK_IMAGE_LAYOUT_UNDEFINED,VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL)};
        toCopy[0].subresourceRange = loRange;
        toCopy[1].subresourceRange = hiRange;
        for (auto& b : toCopy) { b.dstStageMask = VK_PIPELINE_STAGE_2_COPY_BIT; b.dstAccessMask = VK_ACCESS_2_TRANSFER_WRITE_BIT; }
        transition(cmd, toCopy);
        vkCmdCopyBufferToImage(cmd, upload.handle, modelImage, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                               static_cast<uint32_t>(loRegions.size()), loRegions.data());
        vkCmdCopyBufferToImage(cmd, upload.handle, modelHiImage, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                               static_cast<uint32_t>(hiRegions.size()), hiRegions.data());
        std::array toSample{
            barrier(modelImage,VK_IMAGE_ASPECT_COLOR_BIT,VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL),
            barrier(modelHiImage,VK_IMAGE_ASPECT_COLOR_BIT,VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL)};
        toSample[0].subresourceRange = loRange;
        toSample[1].subresourceRange = hiRange;
        for (auto& b : toSample) {
            b.srcStageMask = VK_PIPELINE_STAGE_2_COPY_BIT;
            b.srcAccessMask = VK_ACCESS_2_TRANSFER_WRITE_BIT;
            b.dstStageMask = VK_PIPELINE_STAGE_2_FRAGMENT_SHADER_BIT;
            b.dstAccessMask = VK_ACCESS_2_SHADER_SAMPLED_READ_BIT;
        }
        transition(cmd, toSample);
        const std::array bufferBarriers{
            VkBufferMemoryBarrier2{VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER_2, nullptr,
                VK_PIPELINE_STAGE_2_COPY_BIT, VK_ACCESS_2_TRANSFER_WRITE_BIT,
                VK_PIPELINE_STAGE_2_VERTEX_ATTRIBUTE_INPUT_BIT, VK_ACCESS_2_VERTEX_ATTRIBUTE_READ_BIT,
                VK_QUEUE_FAMILY_IGNORED, VK_QUEUE_FAMILY_IGNORED, modelVertices.handle, 0, vertexBytes},
            VkBufferMemoryBarrier2{VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER_2, nullptr,
                VK_PIPELINE_STAGE_2_COPY_BIT, VK_ACCESS_2_TRANSFER_WRITE_BIT,
                VK_PIPELINE_STAGE_2_INDEX_INPUT_BIT, VK_ACCESS_2_INDEX_READ_BIT,
                VK_QUEUE_FAMILY_IGNORED, VK_QUEUE_FAMILY_IGNORED, modelIndices.handle, 0, indexBytes}};
        VkDependencyInfo dependency{VK_STRUCTURE_TYPE_DEPENDENCY_INFO};
        dependency.bufferMemoryBarrierCount = bufferBarriers.size();
        dependency.pBufferMemoryBarriers = bufferBarriers.data();
        vkCmdPipelineBarrier2(cmd, &dependency);
        VK_CHECK(vkEndCommandBuffer(cmd));
        VkSubmitInfo submit{VK_STRUCTURE_TYPE_SUBMIT_INFO};
        submit.commandBufferCount = 1;
        submit.pCommandBuffers = &cmd;
        VK_CHECK(vkQueueSubmit(queue, 1, &submit, VK_NULL_HANDLE));
        VK_CHECK(vkQueueWaitIdle(queue));
        destroyBuffer(upload);
    }
    void makeTerrain() {
        auto data = chunks::indices();
        treeFirstIndex = static_cast<uint32_t>(data.size());
        const auto tree = treeMesh::indices();
        data.insert(data.end(), tree.begin(), tree.end());
        const VkDeviceSize bytes = data.size() * sizeof(data.front());
        makeBuffer(indices, bytes, VK_BUFFER_USAGE_INDEX_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
        makeBuffer(upload, bytes, VK_BUFFER_USAGE_TRANSFER_SRC_BIT, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
        void* mapped{};
        VK_CHECK(vkMapMemory(device, upload.memory, 0, bytes, 0, &mapped));
        std::memcpy(mapped, data.data(), bytes);
        vkUnmapMemory(device, upload.memory);
        auto cmd = frames.front().cmd;
        VkCommandBufferBeginInfo begin{VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO};
        begin.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
        VK_CHECK(vkBeginCommandBuffer(cmd, &begin));
        VkBufferCopy copy{0, 0, bytes};
        vkCmdCopyBuffer(cmd, upload.handle, indices.handle, 1, &copy);
        VkMemoryBarrier2 barrier{VK_STRUCTURE_TYPE_MEMORY_BARRIER_2};
        barrier.srcStageMask = VK_PIPELINE_STAGE_2_COPY_BIT;
        barrier.srcAccessMask = VK_ACCESS_2_TRANSFER_WRITE_BIT;
        barrier.dstStageMask = VK_PIPELINE_STAGE_2_INDEX_INPUT_BIT;
        barrier.dstAccessMask = VK_ACCESS_2_INDEX_READ_BIT;
        VkDependencyInfo dependency{VK_STRUCTURE_TYPE_DEPENDENCY_INFO};
        dependency.memoryBarrierCount = 1;
        dependency.pMemoryBarriers = &barrier;
        vkCmdPipelineBarrier2(cmd, &dependency);
        VK_CHECK(vkEndCommandBuffer(cmd));
        VkSubmitInfo submit{VK_STRUCTURE_TYPE_SUBMIT_INFO};
        submit.commandBufferCount = 1;
        submit.pCommandBuffers = &cmd;
        VK_CHECK(vkQueueSubmit(queue, 1, &submit, VK_NULL_HANDLE));
        VK_CHECK(vkQueueWaitIdle(queue));
        destroyBuffer(upload);
        for (auto& frame : frames)
            makeBuffer(frame.chunks, chunks::instanceBufferBytes,
                VK_BUFFER_USAGE_VERTEX_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT,
                VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
    }
    VkShaderModule shader(std::span<const uint32_t> words) const {
        VkShaderModuleCreateInfo info{VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO};
        info.codeSize = words.size_bytes();
        info.pCode = words.data();
        VkShaderModule module{};
        VK_CHECK(vkCreateShaderModule(device, &info, nullptr, &module));
        return module;
    }
    void makeVegetation() {
        const auto count = static_cast<uint32_t>(frames.size());
        VkDescriptorPoolSize size{VK_DESCRIPTOR_TYPE_STORAGE_BUFFER,count};
        VkDescriptorPoolCreateInfo poolInfo{VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO};
        poolInfo.maxSets = count;
        poolInfo.poolSizeCount = 1;
        poolInfo.pPoolSizes = &size;
        VK_CHECK(vkCreateDescriptorPool(device, &poolInfo, nullptr, &grassPool));
        VkDescriptorSetAllocateInfo allocateSet{VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO};
        allocateSet.descriptorPool = grassPool;
        allocateSet.descriptorSetCount = 1;
        allocateSet.pSetLayouts = &grassLayout;
        for (auto& frame : frames) {
            makeBuffer(frame.grass, grassBytes,
                VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT | VK_BUFFER_USAGE_INDIRECT_BUFFER_BIT,
                VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
            VK_CHECK(vkAllocateDescriptorSets(device, &allocateSet, &frame.grassSet));
            const VkDescriptorBufferInfo buffer{frame.grass.handle, 0, grassBytes};
            VkWriteDescriptorSet write{VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET};
            write.dstSet = frame.grassSet;
            write.descriptorCount = 1;
            write.descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
            write.pBufferInfo = &buffer;
            vkUpdateDescriptorSets(device, 1, &write, 0, nullptr);
        }
        if (options.config[settings::Grass] > 0 || menuPrebuilds()) grassPlace = makePlacement(grassCompute);
        if (options.config[settings::Forest] > 0 || menuPrebuilds()) {
            uint32_t modelsEnabled = drawIndirectFirstInstance ? 1u : 0u;
            VkSpecializationMapEntry entry{0, 0, sizeof(uint32_t)};
            VkSpecializationInfo spec{};
            spec.mapEntryCount = 1;
            spec.pMapEntries = &entry;
            spec.dataSize = sizeof(modelsEnabled);
            spec.pData = &modelsEnabled;
            forestPlace = makePlacement(forestCompute, &spec);
        }
    }
    VkPipeline makePlacement(std::span<const uint32_t> words, const VkSpecializationInfo* specialization = nullptr) {
        VkComputePipelineCreateInfo info{VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO};
        auto module = shader(words);
        info.stage = {VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, nullptr, 0, VK_SHADER_STAGE_COMPUTE_BIT, module, "main"};
        info.stage.pSpecializationInfo = specialization;
        info.layout = computeLayout;
        VkPipeline result{};
        const auto status = vkCreateComputePipelines(device, VK_NULL_HANDLE, 1, &info, nullptr, &result);
        vkDestroyShaderModule(device, module, nullptr);
        VK_CHECK(status);
        return result;
    }
    void makeWalkProbe() {
        const auto count = static_cast<uint32_t>(frames.size());
        const VkDescriptorPoolSize size{VK_DESCRIPTOR_TYPE_STORAGE_BUFFER,count};
        VkDescriptorPoolCreateInfo poolInfo{VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO};
        poolInfo.maxSets = count;
        poolInfo.poolSizeCount = 1;
        poolInfo.pPoolSizes = &size;
        VK_CHECK(vkCreateDescriptorPool(device,&poolInfo,nullptr,&walkPool));
        VkDescriptorSetAllocateInfo info{VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO};
        info.descriptorPool = walkPool;
        info.descriptorSetCount = 1;
        info.pSetLayouts = &grassLayout;
        for (auto& frame : frames) {
            makeBuffer(frame.groundProbe,16,VK_BUFFER_USAGE_STORAGE_BUFFER_BIT,
                VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
            void* mapped{};
            VK_CHECK(vkMapMemory(device,frame.groundProbe.memory,0,16,0,&mapped));
            frame.groundRead = static_cast<const float*>(mapped);
            VK_CHECK(vkAllocateDescriptorSets(device,&info,&frame.walkSet));
            const VkDescriptorBufferInfo buffer{frame.groundProbe.handle,0,16};
            VkWriteDescriptorSet write{VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET};
            write.dstSet = frame.walkSet;
            write.descriptorCount = 1;
            write.descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
            write.pBufferInfo = &buffer;
            vkUpdateDescriptorSets(device,1,&write,0,nullptr);
        }
        walkProbe = makePlacement(walkCompute);
    }
    void makeContacts() {
        const auto count = static_cast<uint32_t>(frames.size());
        const VkDescriptorPoolSize size{VK_DESCRIPTOR_TYPE_STORAGE_BUFFER,count};
        VkDescriptorPoolCreateInfo poolInfo{VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO};
        poolInfo.maxSets = count;
        poolInfo.poolSizeCount = 1;
        poolInfo.pPoolSizes = &size;
        VK_CHECK(vkCreateDescriptorPool(device,&poolInfo,nullptr,&contactPool));
        VkDescriptorSetAllocateInfo info{VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO};
        info.descriptorPool = contactPool;
        info.descriptorSetCount = 1;
        info.pSetLayouts = &contactLayout;
        for (auto& frame : frames) {
            makeBuffer(frame.contact,sizeof(contact::Upload),VK_BUFFER_USAGE_STORAGE_BUFFER_BIT,
                VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
            VK_CHECK(vkMapMemory(device,frame.contact.memory,0,sizeof(contact::Upload),0,&frame.contactMapped));
            std::memset(frame.contactMapped,0,sizeof(contact::Upload));
            VK_CHECK(vkAllocateDescriptorSets(device,&info,&frame.contactSet));
            const VkDescriptorBufferInfo buffer{frame.contact.handle,0,sizeof(contact::Upload)};
            VkWriteDescriptorSet write{VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET};
            write.dstSet = frame.contactSet;
            write.descriptorCount = 1;
            write.descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
            write.pBufferInfo = &buffer;
            vkUpdateDescriptorSets(device,1,&write,0,nullptr);
        }
    }
    void recordGround(Frame& frame, const View& view) {
        const auto cmd = frame.cmd;
        frame.groundRequest = walkGeneration;
        frame.probeX = position.x;
        frame.probeZ = position.z;
        vkCmdBindPipeline(cmd,VK_PIPELINE_BIND_POINT_COMPUTE,walkProbe);
        vkCmdBindDescriptorSets(cmd,VK_PIPELINE_BIND_POINT_COMPUTE,computeLayout,0,1,&frame.walkSet,0,nullptr);
        vkCmdPushConstants(cmd,computeLayout,VK_SHADER_STAGE_COMPUTE_BIT,0,sizeof(view),&view);
        vkCmdDispatch(cmd,1,1,1);
        VkBufferMemoryBarrier2 barrier{VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER_2};
        barrier.srcStageMask = VK_PIPELINE_STAGE_2_COMPUTE_SHADER_BIT;
        barrier.srcAccessMask = VK_ACCESS_2_SHADER_STORAGE_WRITE_BIT;
        barrier.dstStageMask = VK_PIPELINE_STAGE_2_HOST_BIT;
        barrier.dstAccessMask = VK_ACCESS_2_HOST_READ_BIT;
        barrier.srcQueueFamilyIndex = barrier.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
        barrier.buffer = frame.groundProbe.handle;
        barrier.size = 16;
        VkDependencyInfo dependency{VK_STRUCTURE_TYPE_DEPENDENCY_INFO};
        dependency.bufferMemoryBarrierCount = 1;
        dependency.pBufferMemoryBarriers = &barrier;
        vkCmdPipelineBarrier2(cmd,&dependency);
    }
    void consumeGround(Frame& frame) {
        if (!walking || frame.groundRequest != walkGeneration) return;
        frame.groundRequest = 0;
        const auto* p = frame.groundRead;
        const float slopeX = p[1], slopeZ = p[2];
        const float extrapolate = slopeX*(position.x-frame.probeX)+slopeZ*(position.z-frame.probeZ);
        const float support = p[0]+std::clamp(extrapolate,-1.25f,1.25f);
        // The probe updates support only. An airborne eye keeps its absolute
        // height and velocity, and lands on this latest surface when descending.
        walk.observe(support,slopeX,slopeZ);
        position.y = walk.eye;
    }
    void updateContacts() {
        if (!walking) return;
        // Airborne samples reset the trail tracking and must not bridge takeoff
        // to landing. The absolute eye is one eye-height above the support when
        // grounded, so stamps stay on the surface rather than the camera.
        contacts.advance(position.x,walk.eye-WalkMotion::eyeHeight,position.z,sceneTime,
            settings::weatherNormalized(options.config[settings::Weather]),walk.grounded,!walk.grounded);
    }
    void stageContacts(Frame& frame) {
        stagedContacts = 0;
        stagedRainContacts = 0;
        if (!frame.contactMapped) return;
        contact::Upload upload;
        contacts.stage(position.x,position.z,sceneTime,upload);
        stagedContacts = static_cast<uint32_t>(upload.meta[0]);
        // Mirror weatherContactSplash's exact RECENT RAINY stamp gate here so
        // the host never appends a splash block for a dry or stale trail. The
        // uploaded stamps are already inside the padded trail bounds. meta.z
        // carries the exact active count; meta.xy keep their shader contract.
        for (uint32_t i=0; i<stagedContacts; ++i) {
            const auto& stamp = upload.steps[i];
            const float age = sceneTime - stamp.pointTime[3];
            if (stamp.directionWeather[2] < -0.001f && age >= 0.0f && age <= weatherSplashLife)
                ++stagedRainContacts;
        }
        upload.meta[2] = static_cast<float>(stagedRainContacts);
        std::memcpy(frame.contactMapped,&upload,sizeof(upload));
    }
    bool grassVisible() const {
        if (!options.config[settings::Grass] || position.y > 211.0f) return false;
        // Grass compute only keeps roots below 175 m and within 36 m of the
        // eye height. In the starter basin, bound the nearby field more tightly.
        const float t = std::clamp((std::hypot(position.x,position.z) + 23.0f - 130.0f) / 240.0f, 0.0f, 1.0f);
        float ceiling = 10.33f * (options.config[settings::Foothills] / 100.0f) +
            1.10f * options.config[settings::Mountains] * t*t*(3.0f - 2.0f*t);
        if (oceanEnabled()) ceiling = std::max(ceiling,27.0f) + 40.0f;
        return position.y < ceiling + 36.0f;
    }
    static float groveReach(const View& view) {
        return std::clamp(std::abs(view.sun[3])*view.up[3]*3.20f,1560.0f,maxGroveReach);
    }
    void placeVegetation(const Frame& frame, const View& view, bool grass, bool forest, bool groves) const {
        const auto cmd = frame.cmd;
        // The indexed command occupies two vec4s; instanceCount stays at
        // drawInfo[1].y for the placement shader's atomic append.
        std::array<uint32_t,20 + 5*15 + 1> commands{};
        const std::array<uint32_t,20> legacy{
            15,0,0,0, treeMesh::indexCount,0,treeFirstIndex,0, 0,0,0,0, 4,0,0,0, 4,0,0,0};
        std::copy(legacy.begin(), legacy.end(), commands.begin());
        for (uint32_t v = 0; v < modelMesh::variantCount; ++v) {
            const auto& variant = modelMesh::variants[v];
            const size_t at = 20 + 5*v;
            commands[at] = variant.indexCount;
            commands[at+1] = 0u;
            commands[at+2] = variant.firstIndex;
            commands[at+3] = 0u;
            commands[at+4] = drawIndirectFirstInstance ? (modelBase + variant.baseInstance) : 0u;
        }
        vkCmdUpdateBuffer(cmd, frame.grass.handle, 0, sizeof(commands), commands.data());
        VkBufferMemoryBarrier2 roots{VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER_2};
        roots.srcStageMask = VK_PIPELINE_STAGE_2_ALL_TRANSFER_BIT;
        roots.srcAccessMask = VK_ACCESS_2_TRANSFER_WRITE_BIT;
        roots.dstStageMask = VK_PIPELINE_STAGE_2_COMPUTE_SHADER_BIT | VK_PIPELINE_STAGE_2_DRAW_INDIRECT_BIT;
        roots.dstAccessMask = VK_ACCESS_2_SHADER_STORAGE_READ_BIT | VK_ACCESS_2_SHADER_STORAGE_WRITE_BIT | VK_ACCESS_2_INDIRECT_COMMAND_READ_BIT;
        roots.srcQueueFamilyIndex = roots.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
        roots.buffer = frame.grass.handle;
        roots.size = sizeof(commands);
        VkDependencyInfo dependency{VK_STRUCTURE_TYPE_DEPENDENCY_INFO};
        dependency.bufferMemoryBarrierCount = 1;
        dependency.pBufferMemoryBarriers = &roots;
        vkCmdPipelineBarrier2(cmd, &dependency);
        vkCmdBindDescriptorSets(cmd, VK_PIPELINE_BIND_POINT_COMPUTE, computeLayout, 0, 1, &frame.grassSet, 0, nullptr);
        vkCmdPushConstants(cmd, computeLayout, VK_SHADER_STAGE_COMPUTE_BIT, 0, sizeof(view), &view);
        if (grass) {
            vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_COMPUTE, grassPlace);
            vkCmdDispatch(cmd, grassCells / 64, 1, 1);
        }
        if (forest) {
            vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_COMPUTE, forestPlace);
            // Fixed maximum blocks for the regular 40 m and wide 100 m grove
            // grids. The shader itself rejects cells outside each live
            // projection-dependent side, so the shared packed append list can
            // never exceed groveInnerCells + groveOuterCells roots.
            const uint32_t groveGroups = groves
                ? (groveInnerCells + groveOuterCells + 63u)/64u : 0u;
            vkCmdDispatch(cmd, treeCells / 64 + groveGroups, 1, 1);
        }
        roots.srcStageMask = VK_PIPELINE_STAGE_2_COMPUTE_SHADER_BIT;
        roots.srcAccessMask = VK_ACCESS_2_SHADER_STORAGE_WRITE_BIT;
        roots.dstStageMask = VK_PIPELINE_STAGE_2_VERTEX_SHADER_BIT | VK_PIPELINE_STAGE_2_DRAW_INDIRECT_BIT;
        roots.dstAccessMask = VK_ACCESS_2_SHADER_STORAGE_READ_BIT | VK_ACCESS_2_INDIRECT_COMMAND_READ_BIT;
        roots.size = grassBytes;
        vkCmdPipelineBarrier2(cmd, &dependency);
    }
    enum class Pass { Terrain, Inland, Ocean, Sky, Cloud, Weather, Grass, Tree, Card, Grove, Canopy, Hud, Model, TerrainCapture, Ssdm, SsdmCopy };
    VkPipeline makePipeline(Pass pass, bool wet = false) {
        const bool ui = pass == Pass::Hud;
        using Words = std::span<const uint32_t>;
        const auto words = [&]() -> std::array<Words, 2> {
            switch (pass) {
                case Pass::Hud: return {hudVertex,hudFragment};
                case Pass::Inland: return {inlandVertex,inlandFragment};
                case Pass::Ocean: return {oceanVertex,oceanFragment};
                case Pass::Sky: return {skyVertex,skyFragment};
                case Pass::Cloud: return {skyVertex,cloudOverlayFragment};
                case Pass::Weather: return {weatherVertex,weatherFragment};
                case Pass::Grass: return {grassVertex,grassFragment};
                case Pass::Tree: return {treeVertex,treeFragment};
                case Pass::Model: return {treeModelVertex,treeModelFragment};
                case Pass::Card: return {treeCardVertex,treeCardFragment};
                case Pass::Grove: return {groveCardVertex,groveCardFragment};
                case Pass::Canopy: return {terrainVertex,canopyFragment};
                case Pass::Terrain: return {terrainVertex,terrainFragment};
                case Pass::TerrainCapture: return {terrainVertex,terrainCaptureFragment};
                case Pass::Ssdm: return {ssdmVertex,ssdmFragment};
                // The copy reuses the fullscreen sky vertex shader.
                case Pass::SsdmCopy: return {skyVertex,ssdmCopyFragment};
            }
            throw std::logic_error("Unknown render pass");
        }();
        struct Module {
            VkDevice device;
            VkShaderModule handle;
            ~Module() { vkDestroyShaderModule(device, handle, nullptr); }
        } vert{device, shader(words[0])}, frag{device, shader(words[1])};
        const std::array<VkBool32,2> flags{wet,pass == Pass::Canopy};
        const std::array entries{VkSpecializationMapEntry{0,0,sizeof(VkBool32)},
            VkSpecializationMapEntry{1,sizeof(VkBool32),sizeof(VkBool32)}};
        const VkSpecializationInfo vertexSpec{2, entries.data(), sizeof(flags), flags.data()};
        const VkSpecializationInfo fragmentSpec{1, entries.data(), sizeof(flags), flags.data()};
        const bool special = pass == Pass::Terrain || pass == Pass::TerrainCapture || pass == Pass::Canopy;
        const bool chunked = pass == Pass::Terrain || pass == Pass::TerrainCapture || pass == Pass::Canopy;
        std::array stages{
            VkPipelineShaderStageCreateInfo{VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, nullptr, 0, VK_SHADER_STAGE_VERTEX_BIT, vert.handle, "main", special ? &vertexSpec : nullptr},
            VkPipelineShaderStageCreateInfo{VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, nullptr, 0, VK_SHADER_STAGE_FRAGMENT_BIT, frag.handle, "main", special ? &fragmentSpec : nullptr},
        };
        VkPipelineVertexInputStateCreateInfo vertex{VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO};
        const VkVertexInputBindingDescription binding{0, sizeof(hud::Glyph), VK_VERTEX_INPUT_RATE_INSTANCE};
        const std::array attributes{
            VkVertexInputAttributeDescription{0, 0, VK_FORMAT_R32G32B32A32_SFLOAT, offsetof(hud::Glyph, x)},
            VkVertexInputAttributeDescription{1, 0, VK_FORMAT_R32G32B32_UINT, offsetof(hud::Glyph, rgba)},
        };
        const VkVertexInputBindingDescription chunkBinding{
            0, sizeof(chunks::Instance), VK_VERTEX_INPUT_RATE_INSTANCE};
        const VkVertexInputAttributeDescription chunkAttribute{
            0, 0, VK_FORMAT_R32G32B32A32_SFLOAT, 0};
        const VkVertexInputBindingDescription modelBinding{
            0, modelMesh::vertexStride, VK_VERTEX_INPUT_RATE_VERTEX};
        const std::array modelAttributes{
            VkVertexInputAttributeDescription{0, 0, VK_FORMAT_R32G32B32_SFLOAT, 0},
            VkVertexInputAttributeDescription{1, 0, VK_FORMAT_R32G32B32_SFLOAT, 12},
            VkVertexInputAttributeDescription{2, 0, VK_FORMAT_R32G32_SFLOAT, 24},
            VkVertexInputAttributeDescription{3, 0, VK_FORMAT_R32G32_SFLOAT, 32},
            VkVertexInputAttributeDescription{4, 0, VK_FORMAT_R32G32B32_SFLOAT, 40}};
        if (ui) {
            vertex.vertexBindingDescriptionCount = 1;
            vertex.pVertexBindingDescriptions = &binding;
            vertex.vertexAttributeDescriptionCount = attributes.size();
            vertex.pVertexAttributeDescriptions = attributes.data();
        } else if (chunked) {
            vertex.vertexBindingDescriptionCount = 1;
            vertex.pVertexBindingDescriptions = &chunkBinding;
            vertex.vertexAttributeDescriptionCount = 1;
            vertex.pVertexAttributeDescriptions = &chunkAttribute;
        } else if (pass == Pass::Model) {
            vertex.vertexBindingDescriptionCount = 1;
            vertex.pVertexBindingDescriptions = &modelBinding;
            vertex.vertexAttributeDescriptionCount = static_cast<uint32_t>(modelAttributes.size());
            vertex.pVertexAttributeDescriptions = modelAttributes.data();
        }
        VkPipelineInputAssemblyStateCreateInfo assembly{VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO};
        assembly.topology = ui || pass == Pass::Inland || pass == Pass::Ocean || pass == Pass::Card || pass == Pass::Grove ?
            VK_PRIMITIVE_TOPOLOGY_TRIANGLE_STRIP : pass == Pass::Ssdm ? VK_PRIMITIVE_TOPOLOGY_TRIANGLE_STRIP : VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST;
        VkPipelineViewportStateCreateInfo viewport{VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO};
        viewport.viewportCount = viewport.scissorCount = 1;
        VkPipelineRasterizationStateCreateInfo raster{VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO};
        raster.polygonMode = VK_POLYGON_MODE_FILL;
        raster.cullMode = VK_CULL_MODE_NONE;
        raster.lineWidth = 1;
        VkPipelineMultisampleStateCreateInfo samples{VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO};
        samples.rasterizationSamples = VK_SAMPLE_COUNT_1_BIT;
        VkPipelineDepthStencilStateCreateInfo depth{VK_STRUCTURE_TYPE_PIPELINE_DEPTH_STENCIL_STATE_CREATE_INFO};
        depth.depthTestEnable = !ui;
        depth.depthWriteEnable = !ui && pass != Pass::Sky && pass != Pass::Cloud && pass != Pass::Weather;
        depth.depthCompareOp = pass == Pass::Sky ? VK_COMPARE_OP_EQUAL : VK_COMPARE_OP_GREATER;
        // Default depth state already suits every SSDM pass: GREATER test
        // (reverse-Z), depth writes on, cull none above.
        VkPipelineColorBlendAttachmentState attachment{};
        attachment.colorWriteMask = 0xf;
        if (pass == Pass::Cloud || pass == Pass::Weather) {
            attachment.blendEnable = VK_TRUE;
            attachment.srcColorBlendFactor = VK_BLEND_FACTOR_ONE;
            attachment.dstColorBlendFactor = VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA;
            attachment.colorBlendOp = VK_BLEND_OP_ADD;
            attachment.srcAlphaBlendFactor = VK_BLEND_FACTOR_ONE;
            attachment.dstAlphaBlendFactor = VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA;
            attachment.alphaBlendOp = VK_BLEND_OP_ADD;
        }
        VkPipelineColorBlendStateCreateInfo blend{VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO};
        // Only the capture terrain writes a second attachment (biome
        // weights, blending off); every other pass keeps one attachment.
        const bool capture = pass == Pass::TerrainCapture;
        VkPipelineColorBlendAttachmentState weights{};
        weights.colorWriteMask = 0xf;
        const std::array blendStates{attachment, weights};
        blend.attachmentCount = capture ? 2 : 1;
        blend.pAttachments = blendStates.data();
        const std::array states{VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR};
        VkPipelineDynamicStateCreateInfo dynamic{VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO};
        dynamic.dynamicStateCount = states.size();
        dynamic.pDynamicStates = states.data();
        VkPipelineRenderingCreateInfo rendering{VK_STRUCTURE_TYPE_PIPELINE_RENDERING_CREATE_INFO};
        const VkFormat captureFormats[2] = {colorFormat, VK_FORMAT_R8G8B8A8_UNORM};
        rendering.colorAttachmentCount = capture ? 2 : 1;
        rendering.pColorAttachmentFormats = capture ? captureFormats : &colorFormat;
        rendering.depthAttachmentFormat = VK_FORMAT_D32_SFLOAT;
        VkGraphicsPipelineCreateInfo info{VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO};
        info.pNext = &rendering;
        info.stageCount = stages.size();
        info.pStages = stages.data();
        info.pVertexInputState = &vertex;
        info.pInputAssemblyState = &assembly;
        info.pViewportState = &viewport;
        info.pRasterizationState = &raster;
        info.pMultisampleState = &samples;
        info.pDepthStencilState = &depth;
        info.pColorBlendState = &blend;
        info.pDynamicState = &dynamic;
        info.layout = pass == Pass::Ssdm || pass == Pass::SsdmCopy ? ssdmPipelineLayout : layout;
        VkPipeline handle{};
        VK_CHECK(vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, nullptr, &handle));
        return handle;
    }
    // SSDM needs each capture format usable as BOTH attachment and sampled
    // image; probe the chosen sRGB colour, RGBA8 weights and D32 depth up
    // front and fall back to the one-pass path when any leg is unsupported.
    // Extent support is deliberately NOT cached here: it varies with the
    // window size, so ensureSsdmTarget() rechecks it per target instead of
    // leaving SSDM permanently disabled (or creating oversized targets)
    // after a same-format resize.
    bool probeSsdmFormat(VkFormat format) const {
        const auto usable = [&](VkFormat f, VkImageUsageFlags usage) {
            VkImageFormatProperties props{};
            return vkGetPhysicalDeviceImageFormatProperties(physical, f, VK_IMAGE_TYPE_2D,
                    VK_IMAGE_TILING_OPTIMAL, usage, 0, &props) == VK_SUCCESS;
        };
        return usable(format, VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_SAMPLED_BIT)
            && usable(VK_FORMAT_R8G8B8A8_UNORM, VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_SAMPLED_BIT)
            && usable(VK_FORMAT_D32_SFLOAT, VK_IMAGE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT | VK_IMAGE_USAGE_SAMPLED_BIT);
    }
    void setColorFormat(VkFormat format) {
        if (colorFormat == format) return;
        vkDestroyPipeline(device, pipeline, nullptr);
        vkDestroyPipeline(device, wetPipeline, nullptr);
        vkDestroyPipeline(device, hudPipeline, nullptr);
        vkDestroyPipeline(device, oceanPipeline, nullptr);
        vkDestroyPipeline(device, inlandPipeline, nullptr);
        vkDestroyPipeline(device, skyPipeline, nullptr);
        vkDestroyPipeline(device, cloudPipeline, nullptr);
        vkDestroyPipeline(device, weatherPipeline, nullptr);
        vkDestroyPipeline(device, grassPipeline, nullptr);
        for (auto* p : {&treePipeline, &treeCards, &groveCards, &canopy, &wetCanopy, &modelPipeline}) {
            vkDestroyPipeline(device, *p, nullptr);
            *p = VK_NULL_HANDLE;
        }
        for (auto* p : {&ssdmTerrainPipeline, &ssdmWetTerrainPipeline, &ssdmPipeline, &ssdmCopyPipeline}) {
            vkDestroyPipeline(device, *p, nullptr);
            *p = VK_NULL_HANDLE;
        }
        pipeline = wetPipeline = hudPipeline = oceanPipeline = inlandPipeline = skyPipeline = cloudPipeline = weatherPipeline = grassPipeline = VK_NULL_HANDLE;
        colorFormat = format;
        ssdmSupported = probeSsdmFormat(format);
        // Interactive toggles switch prebuilt pipelines, never compile on click.
        if (!oceanEnabled() || menuAvailable()) pipeline = makePipeline(Pass::Terrain);
        if (oceanEnabled() || menuAvailable()) {
            wetPipeline = makePipeline(Pass::Terrain, true);
            oceanPipeline = makePipeline(Pass::Ocean);
        }
        if (inlandEnabled() || menuAvailable()) inlandPipeline = makePipeline(Pass::Inland);
        skyPipeline = makePipeline(Pass::Sky);
        cloudPipeline = makePipeline(Pass::Cloud);
        weatherPipeline = makePipeline(Pass::Weather);
        if (grassPlace) grassPipeline = makePipeline(Pass::Grass);
        if (forestPlace) {
            treePipeline = makePipeline(Pass::Tree);
            modelPipeline = makePipeline(Pass::Model);
            treeCards = makePipeline(Pass::Card);
            if (options.config[settings::Groves] || menuAvailable()) groveCards = makePipeline(Pass::Grove);
            if (!oceanEnabled() || menuAvailable()) canopy = makePipeline(Pass::Canopy);
            if (oceanEnabled() || menuAvailable()) wetCanopy = makePipeline(Pass::Canopy,true);
        }
        if (hudMapped) hudPipeline = makePipeline(Pass::Hud);
        // Prebuild the togglable SSDM pipelines only when they can be
        // switched to live (interactive window), or when this run's fixed
        // settings actually select Relief + SSDM. Capture/headless runs
        // with SSDM off pay no pipeline compile time.
        if (ssdmSupported && (menuPrebuilds() || ssdmWanted())) {
            if (!oceanEnabled() || menuPrebuilds()) ssdmTerrainPipeline = makePipeline(Pass::TerrainCapture);
            if (oceanEnabled() || menuPrebuilds()) ssdmWetTerrainPipeline = makePipeline(Pass::TerrainCapture, true);
            ssdmPipeline = makePipeline(Pass::Ssdm);
            ssdmCopyPipeline = makePipeline(Pass::SsdmCopy);
        }
    }
    void makeAttachment(VkImage& image, VkDeviceMemory& backing, VkImageView& view, VkFormat format,
                        VkImageUsageFlags usage, VkImageAspectFlags aspect) {
        VkImageCreateInfo info{VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO};
        info.imageType = VK_IMAGE_TYPE_2D;
        info.extent = {extent.width, extent.height, 1};
        info.mipLevels = info.arrayLayers = 1;
        info.format = format;
        info.samples = VK_SAMPLE_COUNT_1_BIT;
        info.usage = usage;
        VK_CHECK(vkCreateImage(device, &info, nullptr, &image));
        VkMemoryRequirements requirements{};
        vkGetImageMemoryRequirements(device, image, &requirements);
        backing = allocate(requirements, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
        VK_CHECK(vkBindImageMemory(device, image, backing, 0));
        view = viewOf(image, format, aspect);
    }
    void makeDepth(SwapImage& target) {
        makeAttachment(target.depth, target.depthMemory, target.depthView, VK_FORMAT_D32_SFLOAT,
            VK_IMAGE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT, VK_IMAGE_ASPECT_DEPTH_BIT);
    }
    // Partial creations are safe to drop: every handle starts null and
    // vkDestroy*/vkFreeMemory on VK_NULL_HANDLE are no-ops here.
    void dropSsdmTarget(SsdmTarget& target) const {
        vkDestroyImageView(device, target.depthView, nullptr);
        vkDestroyImage(device, target.depth, nullptr);
        vkFreeMemory(device, target.depthMemory, nullptr);
        vkDestroyImageView(device, target.weightsView, nullptr);
        vkDestroyImage(device, target.weights, nullptr);
        vkFreeMemory(device, target.weightsMemory, nullptr);
        vkDestroyImageView(device, target.colorView, nullptr);
        vkDestroyImage(device, target.color, nullptr);
        vkFreeMemory(device, target.colorMemory, nullptr);
        const auto set = target.set; // Descriptor allocated once per slot; freed with the pool.
        target = {};
        target.set = set;
    }
    void dropSsdmTargets() {
        for (auto& frame : frames) dropSsdmTarget(frame.ssdm);
    }
    // Lazily allocate this slot's capture images at the current extent and
    // colour format (one slot for a screenshot, both for window/headless).
    // Callers run after this slot's fence has signalled, so a stale target
    // from a previous extent/format can be destroyed safely.
    // Per-extent leg of the SSDM probe: every capture format must accept
    // the current extent. Checked at target creation (not cached with the
    // format in setColorFormat) so a same-format resize neither creates
    // unsupported targets nor leaves SSDM disabled at a later, legal size.
    bool ssdmExtentSupported() const {
        const auto fits = [&](VkFormat f, VkImageUsageFlags usage) {
            VkImageFormatProperties props{};
            if (vkGetPhysicalDeviceImageFormatProperties(physical, f, VK_IMAGE_TYPE_2D,
                    VK_IMAGE_TILING_OPTIMAL, usage, 0, &props) != VK_SUCCESS) return false;
            return extent.width <= props.maxExtent.width && extent.height <= props.maxExtent.height;
        };
        constexpr VkImageUsageFlags colour = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_SAMPLED_BIT;
        return fits(colorFormat, colour)
            && fits(VK_FORMAT_R8G8B8A8_UNORM, colour)
            && fits(VK_FORMAT_D32_SFLOAT, VK_IMAGE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT | VK_IMAGE_USAGE_SAMPLED_BIT);
    }
    bool ensureSsdmTarget(Frame& frame) {
        auto& target = frame.ssdm;
        if (target.ready && target.extent.width == extent.width && target.extent.height == extent.height
            && target.colorFormat == colorFormat) return true;
        dropSsdmTarget(target);
        if (extent.width == ssdmUnsupportedExtent.width && extent.height == ssdmUnsupportedExtent.height
            && extent.width && extent.height) return false;
        if (!ssdmExtentSupported()) {
            ssdmUnsupportedExtent = extent;
            return false;
        }
        constexpr VkImageUsageFlags colour = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_SAMPLED_BIT;
        makeAttachment(target.color, target.colorMemory, target.colorView, colorFormat, colour, VK_IMAGE_ASPECT_COLOR_BIT);
        makeAttachment(target.weights, target.weightsMemory, target.weightsView, VK_FORMAT_R8G8B8A8_UNORM,
            colour, VK_IMAGE_ASPECT_COLOR_BIT);
        makeAttachment(target.depth, target.depthMemory, target.depthView, VK_FORMAT_D32_SFLOAT,
            VK_IMAGE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT | VK_IMAGE_USAGE_SAMPLED_BIT, VK_IMAGE_ASPECT_DEPTH_BIT);
        if (!target.set) {
            VkDescriptorSetAllocateInfo info{VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO};
            info.descriptorPool = ssdmPool;
            info.descriptorSetCount = 1;
            info.pSetLayouts = &ssdmSetLayout;
            VK_CHECK(vkAllocateDescriptorSets(device, &info, &target.set));
        }
        const std::array infos{
            VkDescriptorImageInfo{ssdmSampler, target.colorView, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL},
            VkDescriptorImageInfo{ssdmSampler, target.weightsView, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL},
            VkDescriptorImageInfo{ssdmSampler, target.depthView, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL}};
        std::array<VkWriteDescriptorSet, 3> writes{};
        for (uint32_t i = 0; i < 3; ++i) {
            writes[i].sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
            writes[i].dstSet = target.set;
            writes[i].dstBinding = i;
            writes[i].descriptorCount = 1;
            writes[i].descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
            writes[i].pImageInfo = &infos[i];
        }
        vkUpdateDescriptorSets(device, static_cast<uint32_t>(writes.size()), writes.data(), 0, nullptr);
        target.extent = extent;
        target.colorFormat = colorFormat;
        target.ready = true;
        target.sampled = false;
        return true;
    }
    void dropTarget(const SwapImage& target) const {
        vkDestroySemaphore(device, target.complete, nullptr);
        vkDestroyImageView(device, target.depthView, nullptr);
        vkDestroyImage(device, target.depth, nullptr);
        vkFreeMemory(device, target.depthMemory, nullptr);
        vkDestroyImageView(device, target.color, nullptr);
    }
    void dropSwapchain() {
        for (const auto& image : images) dropTarget(image);
        images.clear();
        rawImages.clear();
        if (swapchain) vkDestroySwapchainKHR(device, swapchain, nullptr);
        swapchain = VK_NULL_HANDLE;
    }
    std::vector<VkImage> rawImages;
    bool rebuildSwapchain() {
        int width{}, height{};
        glfwGetFramebufferSize(window, &width, &height);
        while (!glfwWindowShouldClose(window) && (!width || !height)) {
            glfwWaitEvents();
            glfwGetFramebufferSize(window, &width, &height);
        }
        if (glfwWindowShouldClose(window)) return false;
        VK_CHECK(vkDeviceWaitIdle(device));
        dropSsdmTargets(); // Extent/format may change; recreated lazily per slot.
        dropSwapchain();
        VkSurfaceCapabilitiesKHR caps{};
        VK_CHECK(vkGetPhysicalDeviceSurfaceCapabilitiesKHR(physical, surface, &caps));
        extent = caps.currentExtent;
        if (extent.width == std::numeric_limits<uint32_t>::max()) {
            extent.width = std::clamp(static_cast<uint32_t>(width), caps.minImageExtent.width, caps.maxImageExtent.width);
            extent.height = std::clamp(static_cast<uint32_t>(height), caps.minImageExtent.height, caps.maxImageExtent.height);
        }
        uint32_t count{};
        VK_CHECK(vkGetPhysicalDeviceSurfaceFormatsKHR(physical, surface, &count, nullptr));
        std::vector<VkSurfaceFormatKHR> formats(count);
        VK_CHECK(vkGetPhysicalDeviceSurfaceFormatsKHR(physical, surface, &count, formats.data()));
        const auto srgb = std::find_if(formats.begin(), formats.end(), [](auto f) {
            return (f.format == VK_FORMAT_B8G8R8A8_SRGB || f.format == VK_FORMAT_R8G8B8A8_SRGB) && f.colorSpace == VK_COLOR_SPACE_SRGB_NONLINEAR_KHR;
        });
        if (srgb == formats.end()) throw std::runtime_error("No sRGB swapchain format available");
        setColorFormat(srgb->format);
        VK_CHECK(vkGetPhysicalDeviceSurfacePresentModesKHR(physical, surface, &count, nullptr));
        std::vector<VkPresentModeKHR> modes(count);
        VK_CHECK(vkGetPhysicalDeviceSurfacePresentModesKHR(physical, surface, &count, modes.data()));
        presentMode = VK_PRESENT_MODE_FIFO_KHR;
        if (!options.vsync) {
            for (const auto fast : {VK_PRESENT_MODE_IMMEDIATE_KHR, VK_PRESENT_MODE_MAILBOX_KHR}) {
                if (std::find(modes.begin(), modes.end(), fast) != modes.end()) { presentMode = fast; break; }
            }
        }
        VkSwapchainCreateInfoKHR info{VK_STRUCTURE_TYPE_SWAPCHAIN_CREATE_INFO_KHR};
        info.surface = surface;
        info.minImageCount = std::max(3u, caps.minImageCount);
        if (caps.maxImageCount) info.minImageCount = std::min(info.minImageCount, caps.maxImageCount);
        info.imageFormat = srgb->format;
        info.imageColorSpace = srgb->colorSpace;
        info.imageExtent = extent;
        info.imageArrayLayers = 1;
        info.imageUsage = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT;
        info.preTransform = caps.currentTransform;
        for (const auto alpha : {VK_COMPOSITE_ALPHA_OPAQUE_BIT_KHR, VK_COMPOSITE_ALPHA_PRE_MULTIPLIED_BIT_KHR,
                VK_COMPOSITE_ALPHA_POST_MULTIPLIED_BIT_KHR, VK_COMPOSITE_ALPHA_INHERIT_BIT_KHR}) {
            if (caps.supportedCompositeAlpha & alpha) { info.compositeAlpha = alpha; break; }
        }
        info.presentMode = presentMode;
        info.clipped = VK_TRUE;
        VK_CHECK(vkCreateSwapchainKHR(device, &info, nullptr, &swapchain));
        VK_CHECK(vkGetSwapchainImagesKHR(device, swapchain, &count, nullptr));
        rawImages.resize(count);
        VK_CHECK(vkGetSwapchainImagesKHR(device, swapchain, &count, rawImages.data()));
        images.resize(count);
        for (uint32_t i = 0; i < count; i++) {
            auto& image = images[i];
            image.color = viewOf(rawImages[i], colorFormat, VK_IMAGE_ASPECT_COLOR_BIT);
            image.complete = semaphore();
            makeDepth(image);
        }
        resized = false;
        hudDirty = true;
        return true;
    }
    void scrollSpeed(double wheel) {
        if (settings::scrollFlightSpeed(options.config,speedWheel,wheel)) menu.dirty = hudDirty = true;
    }
    void input(float dt) {
        if (!glfwGetWindowAttrib(window, GLFW_FOCUSED)) { releaseMouse(); menu.dragging = -1; }
        auto down = [&](int key) { return glfwGetKey(window, key) == GLFW_PRESS; };
        if (!captured) return;
        double x{}, y{};
        glfwGetCursorPos(window, &x, &y);
        yaw += static_cast<float>(x - mouseX) * 0.0025f;
        pitch = std::clamp(pitch - static_cast<float>(y - mouseY) * 0.0025f, -1.55f, 1.55f);
        mouseX = x; mouseY = y;
        const bool boost = down(GLFW_KEY_LEFT_SHIFT);
        const float speed = walking ? (boost ? 8.0f : 4.5f) : options.config[settings::Speed] * (boost ? 4.67f : 1.0f);
        const float u = down(GLFW_KEY_W)-down(GLFW_KEY_S), v = down(GLFW_KEY_D)-down(GLFW_KEY_A);
        const auto delta = movementDelta(yaw,pitch,u,v,walking,dt*speed);
        if (walking) {
            // Jumping or walking off an edge leaves grounded=false, but the
            // horizontal WASD input continues. WalkMotion handles the slope
            // projection while grounded and the gravity/landing while airborne.
            const auto actual = walk.step(dt,{delta.x,0.0f,delta.z},down(GLFW_KEY_SPACE));
            position = position + Vec3{actual.x,0.0f,actual.z};
            // Before the first probe the eye is not calibrated yet; keep the
            // requested/capture view height for that one buffered frame.
            if (walk.probeReady) position.y = walk.eye;
            return;
        }
        Vec3 motion{delta.x,delta.y,delta.z};
        position.y += dt*speed*(down(GLFW_KEY_SPACE)-down(GLFW_KEY_LEFT_CONTROL));
        position = position + motion;
    }
    void setView(const std::array<float,5>& v) { position = {v[0],v[1],v[2]}; yaw = v[3]; pitch = v[4]; }
    View camera() const {
        const Vec3 forward{std::sin(yaw)*std::cos(pitch), std::sin(pitch), std::cos(yaw)*std::cos(pitch)};
        const Vec3 right{std::cos(yaw), 0, -std::sin(yaw)};
        const Vec3 up = cross(forward, right);
        const auto& config = options.config;
        const float vertical = 1.0f / std::tan(settings::verticalFov(config[settings::Fov]) * 0.5f);
        const float seed = config[settings::Seed];
        const int detail = chunks::tier(config[settings::Lod]);
        const float angle = config[settings::Sun] * (std::numbers::pi_v<float> / 180.0f);
        const float horizontal = std::cos(angle);
        return {pack(position, config[settings::Haze] / 100.0f), pack(right,vertical*extent.height/extent.width),pack(up,vertical),
            pack(forward,0.25f), {seed, 73.173f * seed, -37.819f * seed, chunks::spacing(detail)},
            {sceneTime, (inlandEnabled() ? -1.0f : 1.0f) * chunks::maxStep(detail),
                config[settings::Clouds] / 100.0f, float(1024*config[settings::Wind] + 512*config[settings::Groves]
                    + 128*config[settings::Materials] + config[settings::Forest]
                    + settings::weatherPacking(config[settings::Weather]))},
            {config[settings::Foothills] / 100.0f, float(config[settings::Mountains]),
                float(128*config[settings::Lod]+config[settings::Smoothness]), config[settings::Grass] / 100.0f},
            {0.480f * horizontal, std::sin(angle), -0.8773f * horizontal, (oceanEnabled() ? 1.0f : -1.0f)*float(extent.height)}};
    }
    void flyover(float fraction) {
        const float phase = fraction * (2.0f * std::numbers::pi_v<float>);
        position = {88.0f * std::sin(phase), 95.0f, -100.0f + 35.0f * (1.0f - std::cos(phase))};
        yaw = 0.24f + 0.45f * std::sin(phase);
        sceneTime = 12.0f * fraction;
    }
    void updateHud(Clock::time_point now) {
        const double elapsed = std::chrono::duration<double>(now - hudTick).count();
        if (!hudDirty && elapsed < 0.25) return;
        if (hudDirty) overlay.history.fill(0);
        overlay.update(!hudDirty ? hudFrames / elapsed : 0.0, !hudDirty && hudGpuCount ? hudGpuSum / hudGpuCount : -1.0,
            extent.width, extent.height, terrainTriangleCount,
            int(terrainDrawCount), options.config[settings::Seed], presentName(),
            walking, options.config[settings::Speed]);
        hudTick = now;
        hudFrames = hudGpuCount = 0;
        hudGpuSum = 0.0;
        hudDirty = false;
    }
    void drawOverlay(Frame& frame, const hud::Overlay& layer, unsigned index, PanelBox box) {
        const VkDeviceSize offset = (slot * frame.overlayVersion.size() + index) * hudStride;
        if (frame.overlayVersion[index] != layer.version) {
            // This slot's fence has already signaled. The other slot keeps its own copy.
            std::memcpy(static_cast<char*>(hudMapped) + offset, layer.glyphs.data(), layer.count * sizeof(hud::Glyph));
            frame.overlayVersion[index] = layer.version;
        }
        const float x = 2.0f * box.scale / extent.width, y = 2.0f * box.scale / extent.height;
        const std::array transform{x, y, -1.0f + 2*box.x/extent.width, -1.0f + 2*box.y/extent.height};
        vkCmdBindPipeline(frame.cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, hudPipeline);
        vkCmdPushConstants(frame.cmd, layout, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0,
            sizeof(transform), transform.data());
        vkCmdBindVertexBuffers(frame.cmd, 0, 1, &hudBuffer.handle, &offset);
        vkCmdDraw(frame.cmd, 4, static_cast<uint32_t>(layer.count), 0, 0);
    }
    void collect(size_t i) {
        auto& timing = frames[i].timing;
        if (timing == Timing::None) return;
        std::array<uint64_t,queryStride> ticks{};
        const bool profile = options.profile && timing == Timing::Benchmark;
        VK_CHECK(vkGetQueryPoolResults(device, queries, static_cast<uint32_t>(queryStride*i), profile ? queryStride : 2,
            sizeof(ticks), ticks.data(), sizeof(uint64_t), VK_QUERY_RESULT_64_BIT));
        const uint64_t mask = timestampBits == 64 ? ~uint64_t{} : (uint64_t{1} << timestampBits) - 1;
        const auto time = [&](unsigned a, unsigned b) {
            return static_cast<double>((ticks[b] - ticks[a]) & mask) * properties.limits.timestampPeriod / 1e6;
        };
        const double ms = time(0,1);
        if (profile) {
            // Intervals are (start,end) mark pairs, not a chain: the SSDM
            // path reorders terrain/trees, so each mode maps the same marks
            // to its own order. When SSDM is off, marks 9/10 are adjacent
            // (zero relief) and the legacy order is exact.
            constexpr std::array<std::pair<uint32_t, uint32_t>, 9> legacy{{
                {0,2}, {2,5}, {4,3}, {9,10}, {3,6}, {6,7}, {7,8}, {8,11}, {11,1}}};
            constexpr std::array<std::pair<uint32_t, uint32_t>, 9> displaced{{
                {0,2}, {10,5}, {4,3}, {9,10}, {5,6}, {6,7}, {7,8}, {8,11}, {11,1}}};
            const auto& order = frames[i].ssdmUsed ? displaced : legacy;
            for (size_t j = 0; j < passTimes.size(); ++j) passTimes[j].push_back(time(order[j].first, order[j].second));
        }
        if (timing == Timing::Benchmark) gpuTimes.push_back(ms);
        if (showHud() && !hudDirty) { hudGpuSum += ms; ++hudGpuCount; }
        timing = Timing::None;
    }
    static void transition(VkCommandBuffer cmd, std::span<const VkImageMemoryBarrier2> barriers) {
        VkDependencyInfo info{VK_STRUCTURE_TYPE_DEPENDENCY_INFO};
        info.imageMemoryBarrierCount = barriers.size();
        info.pImageMemoryBarriers = barriers.data();
        vkCmdPipelineBarrier2(cmd, &info);
    }
    static VkImageMemoryBarrier2 barrier(VkImage image, VkImageAspectFlags aspect, VkImageLayout oldLayout, VkImageLayout newLayout) {
        VkImageMemoryBarrier2 b{VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER_2};
        b.oldLayout = oldLayout;
        b.newLayout = newLayout;
        b.srcQueueFamilyIndex = b.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
        b.image = image;
        b.subresourceRange = range(aspect);
        return b;
    }
    void render(Frame& frame, const SwapImage& image, VkImage colorImage) {
        const auto cmd = frame.cmd;
        const auto view = camera();
        const bool grass = grassVisible();
        const bool forest = options.config[settings::Forest] > 0;
        const bool trees = forest && position.y < 1800.0f;
        const auto mark = [&](uint32_t index) {
            if (options.profile && frame.timing == Timing::Benchmark)
                vkCmdWriteTimestamp2(cmd, VK_PIPELINE_STAGE_2_BOTTOM_OF_PIPE_BIT, queries, uint32_t(queryStride*slot)+index);
        };
        const bool groves = trees && options.config[settings::Groves];
        const int detail = chunks::tier(options.config[settings::Lod]);
        chunks::selectLeaves(position.x, position.z, detail, terrainChunks);
        if (terrainChunks.size() > chunks::maxChunks)
            throw std::runtime_error("Terrain chunk guard exhausted");
        canopyChunks.clear();
        if (forest) {
            const float reach = groveReach(view);
            const float start = groves ? reach-std::min(450.0f,reach*.20f) : 430.0f;
            for (const auto& leaf : terrainChunks)
                if (chunks::maxDistance(leaf, position.x, position.z) >= start)
                    canopyChunks.push_back(leaf);
            if (canopyChunks.size() > chunks::maxChunks)
                throw std::runtime_error("Canopy chunk guard exhausted");
        }
        chunkInstances.clear();
        chunkInstances.reserve(terrainChunks.size() + canopyChunks.size());
        for (const auto& leaf : terrainChunks) chunkInstances.push_back(chunks::instance(leaf, detail));
        for (const auto& leaf : canopyChunks) chunkInstances.push_back(chunks::instance(leaf, detail));
        terrainTriangleCount = static_cast<uint32_t>(terrainChunks.size()) * chunks::chunkTriangles;
        terrainDrawCount = 1;
        if (grass || trees) placeVegetation(frame,view,grass,trees,groves);
        if (walking && window) recordGround(frame,view);
        mark(2);
        // vkCmdUpdateBuffer (and its transfer barrier) cannot live inside a
        // dynamic rendering scope, so stage the chunk instances here,
        // before either the capture or the legacy rendering begins.
        if (!chunkInstances.empty()) {
            const VkDeviceSize chunkBytes = chunkInstances.size() * sizeof(chunks::Instance);
            vkCmdUpdateBuffer(cmd, frame.chunks.handle, 0, chunkBytes, chunkInstances.data());
            VkBufferMemoryBarrier2 chunkBarrier{VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER_2};
            chunkBarrier.srcStageMask = VK_PIPELINE_STAGE_2_ALL_TRANSFER_BIT;
            chunkBarrier.srcAccessMask = VK_ACCESS_2_TRANSFER_WRITE_BIT;
            chunkBarrier.dstStageMask = VK_PIPELINE_STAGE_2_VERTEX_ATTRIBUTE_INPUT_BIT;
            chunkBarrier.dstAccessMask = VK_ACCESS_2_VERTEX_ATTRIBUTE_READ_BIT;
            chunkBarrier.srcQueueFamilyIndex = chunkBarrier.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
            chunkBarrier.buffer = frame.chunks.handle;
            chunkBarrier.size = chunkBytes;
            VkDependencyInfo chunkDependency{VK_STRUCTURE_TYPE_DEPENDENCY_INFO};
            chunkDependency.bufferMemoryBarrierCount = 1;
            chunkDependency.pBufferMemoryBarriers = &chunkBarrier;
            vkCmdPipelineBarrier2(cmd, &chunkDependency);
        }
        const bool wet = oceanEnabled();
        const VkPipeline captureTerrain = wet ? ssdmWetTerrainPipeline : ssdmTerrainPipeline;
        // Conservative SSDM early-out: the relief fade ends ~45 m from the
        // eye, and terrain peaks stay well below ~1100 m (Mountains slider
        // max 840 m times the bounded crest profile, plus foothills), so
        // above 1200 m no displaced fragment can be visible and the plain
        // base terrain is restored by the copy pass regardless.
        const bool useSsdm = ssdmWanted() && captureTerrain && ssdmPipeline && ssdmCopyPipeline
            && position.y <= 1200.0f && ensureSsdmTarget(frame);
        frame.ssdmUsed = useSsdm;
        // Shared chunked-terrain draw: (re)binds the instance vertex buffer
        // every time, which also restores it after the model pipeline has
        // bound its own vertices to binding 0. Callers bind the shared
        // UINT16 chunk index buffer before drawing.
        const auto drawChunks = [&](VkPipeline p, uint32_t count, uint32_t firstInstance) {
            const VkDeviceSize chunkOffset{};
            vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, p);
            vkCmdBindVertexBuffers(cmd, 0, 1, &frame.chunks.handle, &chunkOffset);
            vkCmdDrawIndexed(cmd, chunks::indexCount, count, 0, 0, firstInstance);
        };
        const auto drawTrees = [&]() {
            if (trees) {
                vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, treePipeline);
                vkCmdDrawIndexedIndirect(cmd, frame.grass.handle, treeDrawOffset, 1, sizeof(VkDrawIndexedIndirectCommand));
                if (modelPipeline && drawIndirectFirstInstance) {
                    const VkDeviceSize offset{};
                    vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, modelPipeline);
                    vkCmdBindVertexBuffers(cmd, 0, 1, &modelVertices.handle, &offset);
                    vkCmdBindIndexBuffer(cmd, modelIndices.handle, 0, VK_INDEX_TYPE_UINT32);
                    if (multiDrawIndirect) {
                        vkCmdDrawIndexedIndirect(cmd, frame.grass.handle, modelDrawOffset, modelMesh::variantCount, sizeof(VkDrawIndexedIndirectCommand));
                    } else {
                        for (uint32_t v = 0; v < modelMesh::variantCount; ++v)
                            vkCmdDrawIndexedIndirect(cmd, frame.grass.handle, modelDrawOffset + v * sizeof(VkDrawIndexedIndirectCommand), 1, sizeof(VkDrawIndexedIndirectCommand));
                    }
                    // Restore the shared UINT16 chunk index for terrain/canopy.
                    vkCmdBindIndexBuffer(cmd, indices.handle, 0, VK_INDEX_TYPE_UINT16);
                }
            }
            mark(5);
        };
        if (useSsdm) {
            auto& tgt = frame.ssdm;
            const auto sampledStage = tgt.sampled
                ? VK_PIPELINE_STAGE_2_VERTEX_SHADER_BIT | VK_PIPELINE_STAGE_2_FRAGMENT_SHADER_BIT
                : VK_PIPELINE_STAGE_2_TOP_OF_PIPE_BIT;
            const auto sampledAccess = tgt.sampled ? VK_ACCESS_2_SHADER_SAMPLED_READ_BIT : VkAccessFlags2(0);
            const auto oldColour = tgt.sampled ? VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL : VK_IMAGE_LAYOUT_UNDEFINED;
            auto capColour = barrier(tgt.color, VK_IMAGE_ASPECT_COLOR_BIT, oldColour, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL);
            capColour.srcStageMask = sampledStage;
            capColour.srcAccessMask = sampledAccess;
            capColour.dstStageMask = VK_PIPELINE_STAGE_2_COLOR_ATTACHMENT_OUTPUT_BIT;
            capColour.dstAccessMask = VK_ACCESS_2_COLOR_ATTACHMENT_WRITE_BIT;
            auto capWeights = barrier(tgt.weights, VK_IMAGE_ASPECT_COLOR_BIT, oldColour, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL);
            capWeights.srcStageMask = sampledStage;
            capWeights.srcAccessMask = sampledAccess;
            capWeights.dstStageMask = VK_PIPELINE_STAGE_2_COLOR_ATTACHMENT_OUTPUT_BIT;
            capWeights.dstAccessMask = VK_ACCESS_2_COLOR_ATTACHMENT_WRITE_BIT;
            auto capDepth = barrier(tgt.depth, VK_IMAGE_ASPECT_DEPTH_BIT, oldColour, VK_IMAGE_LAYOUT_DEPTH_ATTACHMENT_OPTIMAL);
            capDepth.srcStageMask = sampledStage;
            capDepth.srcAccessMask = sampledAccess;
            capDepth.dstStageMask = VK_PIPELINE_STAGE_2_EARLY_FRAGMENT_TESTS_BIT | VK_PIPELINE_STAGE_2_LATE_FRAGMENT_TESTS_BIT;
            capDepth.dstAccessMask = VK_ACCESS_2_DEPTH_STENCIL_ATTACHMENT_WRITE_BIT;
            transition(cmd, std::array{capColour, capWeights, capDepth});
            tgt.sampled = false;
            // Terrain is drawn exactly once, into colour+weights+depth.
            // Clears are zero: reverse-Z depth 0, empty mask 0. Depth and
            // weights are STORED (sampled below); colour is never read at
            // pixels the terrain did not write (the sky fills those).
            VkRenderingAttachmentInfo capTarget{VK_STRUCTURE_TYPE_RENDERING_ATTACHMENT_INFO};
            capTarget.imageView = tgt.colorView;
            capTarget.imageLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
            capTarget.loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR;
            capTarget.storeOp = VK_ATTACHMENT_STORE_OP_STORE;
            VkRenderingAttachmentInfo capMask{VK_STRUCTURE_TYPE_RENDERING_ATTACHMENT_INFO};
            capMask.imageView = tgt.weightsView;
            capMask.imageLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
            capMask.loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR;
            capMask.storeOp = VK_ATTACHMENT_STORE_OP_STORE;
            VkRenderingAttachmentInfo capZ{VK_STRUCTURE_TYPE_RENDERING_ATTACHMENT_INFO};
            capZ.imageView = tgt.depthView;
            capZ.imageLayout = VK_IMAGE_LAYOUT_DEPTH_ATTACHMENT_OPTIMAL;
            capZ.loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR;
            capZ.storeOp = VK_ATTACHMENT_STORE_OP_STORE;
            capZ.clearValue.depthStencil = {0, 0};
            const std::array capAttachments{capTarget, capMask};
            VkRenderingInfo capture{VK_STRUCTURE_TYPE_RENDERING_INFO};
            capture.renderArea = {{0, 0}, extent};
            capture.layerCount = 1;
            capture.colorAttachmentCount = 2;
            capture.pColorAttachments = capAttachments.data();
            capture.pDepthAttachment = &capZ;
            vkCmdBeginRendering(cmd, &capture);
            const VkViewport viewport{0, 0, static_cast<float>(extent.width), static_cast<float>(extent.height), 0, 1};
            vkCmdSetViewport(cmd, 0, 1, &viewport);
            vkCmdSetScissor(cmd, 0, 1, &capture.renderArea);
            vkCmdPushConstants(cmd, layout, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(view), &view);
            vkCmdBindDescriptorSets(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, layout, 1, 1, &materialSet, 0, nullptr);
            vkCmdBindDescriptorSets(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, layout, 2, 1, &frame.contactSet, 0, nullptr);
            if (grass || trees) vkCmdBindDescriptorSets(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, layout, 0, 1, &frame.grassSet, 0, nullptr);
            vkCmdBindIndexBuffer(cmd, indices.handle, 0, VK_INDEX_TYPE_UINT16);
            mark(4);
            drawChunks(captureTerrain, static_cast<uint32_t>(terrainChunks.size()), 0);
            mark(3);
            vkCmdEndRendering(cmd);
            auto readColour = barrier(tgt.color, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
            readColour.srcStageMask = VK_PIPELINE_STAGE_2_COLOR_ATTACHMENT_OUTPUT_BIT;
            readColour.srcAccessMask = VK_ACCESS_2_COLOR_ATTACHMENT_WRITE_BIT;
            readColour.dstStageMask = VK_PIPELINE_STAGE_2_VERTEX_SHADER_BIT | VK_PIPELINE_STAGE_2_FRAGMENT_SHADER_BIT;
            readColour.dstAccessMask = VK_ACCESS_2_SHADER_SAMPLED_READ_BIT;
            auto readWeights = barrier(tgt.weights, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
            readWeights.srcStageMask = VK_PIPELINE_STAGE_2_COLOR_ATTACHMENT_OUTPUT_BIT;
            readWeights.srcAccessMask = VK_ACCESS_2_COLOR_ATTACHMENT_WRITE_BIT;
            readWeights.dstStageMask = VK_PIPELINE_STAGE_2_VERTEX_SHADER_BIT | VK_PIPELINE_STAGE_2_FRAGMENT_SHADER_BIT;
            readWeights.dstAccessMask = VK_ACCESS_2_SHADER_SAMPLED_READ_BIT;
            auto readDepth = barrier(tgt.depth, VK_IMAGE_ASPECT_DEPTH_BIT, VK_IMAGE_LAYOUT_DEPTH_ATTACHMENT_OPTIMAL, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
            // The capture terrain declares early_fragment_tests and stores
            // depth, so both fragment-test stages can own the writes.
            readDepth.srcStageMask = VK_PIPELINE_STAGE_2_EARLY_FRAGMENT_TESTS_BIT | VK_PIPELINE_STAGE_2_LATE_FRAGMENT_TESTS_BIT;
            readDepth.srcAccessMask = VK_ACCESS_2_DEPTH_STENCIL_ATTACHMENT_READ_BIT | VK_ACCESS_2_DEPTH_STENCIL_ATTACHMENT_WRITE_BIT;
            readDepth.dstStageMask = VK_PIPELINE_STAGE_2_VERTEX_SHADER_BIT | VK_PIPELINE_STAGE_2_FRAGMENT_SHADER_BIT;
            readDepth.dstAccessMask = VK_ACCESS_2_SHADER_SAMPLED_READ_BIT;
            transition(cmd, std::array{readColour, readWeights, readDepth});
            tgt.sampled = true;
        }
        auto color = barrier(colorImage, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL);
        color.srcStageMask = color.dstStageMask = VK_PIPELINE_STAGE_2_COLOR_ATTACHMENT_OUTPUT_BIT;
        color.dstAccessMask = VK_ACCESS_2_COLOR_ATTACHMENT_WRITE_BIT;
        auto depth = barrier(image.depth, VK_IMAGE_ASPECT_DEPTH_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_DEPTH_ATTACHMENT_OPTIMAL);
        depth.srcStageMask = depth.dstStageMask = VK_PIPELINE_STAGE_2_EARLY_FRAGMENT_TESTS_BIT | VK_PIPELINE_STAGE_2_LATE_FRAGMENT_TESTS_BIT;
        depth.dstAccessMask = VK_ACCESS_2_DEPTH_STENCIL_ATTACHMENT_WRITE_BIT;
        const std::array barriers{color, depth};
        transition(cmd, barriers);
        VkRenderingAttachmentInfo target{VK_STRUCTURE_TYPE_RENDERING_ATTACHMENT_INFO};
        target.imageView = image.color;
        target.imageLayout = color.newLayout;
        // The far-depth sky fills every pixel not written by terrain/water.
        target.loadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE;
        target.storeOp = VK_ATTACHMENT_STORE_OP_STORE;
        VkRenderingAttachmentInfo z{VK_STRUCTURE_TYPE_RENDERING_ATTACHMENT_INFO};
        z.imageView = image.depthView;
        z.imageLayout = depth.newLayout;
        z.loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR;
        z.storeOp = VK_ATTACHMENT_STORE_OP_DONT_CARE;
        z.clearValue.depthStencil = {0, 0};
        VkRenderingInfo rendering{VK_STRUCTURE_TYPE_RENDERING_INFO};
        rendering.renderArea = {{0, 0}, extent};
        rendering.layerCount = 1;
        rendering.colorAttachmentCount = 1;
        rendering.pColorAttachments = &target;
        rendering.pDepthAttachment = &z;
        vkCmdBeginRendering(cmd, &rendering);
        const VkViewport viewport{0, 0, static_cast<float>(extent.width), static_cast<float>(extent.height), 0, 1};
        vkCmdSetViewport(cmd, 0, 1, &viewport);
        vkCmdSetScissor(cmd, 0, 1, &rendering.renderArea);
        vkCmdPushConstants(cmd, layout, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(view), &view);
        vkCmdBindDescriptorSets(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, layout, 1, 1, &materialSet, 0, nullptr);
        vkCmdBindDescriptorSets(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, layout, 2, 1, &frame.contactSet, 0, nullptr);
        vkCmdBindIndexBuffer(cmd, indices.handle, 0, VK_INDEX_TYPE_UINT16);
        if (grass || trees) vkCmdBindDescriptorSets(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, layout, 0, 1, &frame.grassSet, 0, nullptr);
        if (useSsdm) {
            // Final pass, before waters/canopy/etc.: the copy restores the
            // exact base terrain colour+depth, then the displaced grid
            // draws over it with GREATER depth. Trees follow the grid.
            vkCmdBindDescriptorSets(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, ssdmPipelineLayout, 3, 1, &frame.ssdm.set, 0, nullptr);
            vkCmdPushConstants(cmd, ssdmPipelineLayout, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(view), &view);
            mark(9);
            vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, ssdmCopyPipeline);
            vkCmdDraw(cmd, 3, 1, 0, 0);
            vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, ssdmPipeline);
            if (extent.width > 1 && extent.height > 1) {
                // Contract grid sizing: smallest step keeping the sampled
                // cell count within budget, one TRIANGLE_STRIP per row.
                uint32_t step = 2;
                const auto cells = [&](uint32_t s) {
                    return uint64_t((extent.width + s - 1) / s) * ((extent.height + s - 1) / s);
                };
                while (cells(step) > 220000) ++step;
                const uint32_t cols = (extent.width - 2) / step + 2;  // ceil((w-1)/step)+1 vertices per row half
                const uint32_t rows = (extent.height - 2) / step + 1; // ceil((h-1)/step) row instances
                vkCmdDraw(cmd, 2 * cols, rows, 0, 0);
            }
            mark(10);
            drawTrees();
        } else {
            mark(9);
            mark(10); // Adjacent marks: zero-cost disabled relief interval.
            // Close opaque crowns can hide large parts of the forest floor.
            // Let terrain's early-depth test reject those expensive material pixels.
            drawTrees();
            mark(4);
            drawChunks(wet ? wetPipeline : pipeline, static_cast<uint32_t>(terrainChunks.size()), 0);
            mark(3);
        }
        if (trees) {
            vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, treeCards);
            vkCmdDrawIndirect(cmd, frame.grass.handle, cardDrawOffset, 1, drawStride);
        }
        mark(6);
        if (groves) {
            vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, groveCards);
            vkCmdDrawIndirect(cmd, frame.grass.handle, groveDrawOffset, 1, drawStride);
        }
        mark(7);
        if (forest && !canopyChunks.empty()) {
            // The canopy list is the same selected leaves, filtered to chunks
            // whose far corner reaches the handoff distance. The shader keeps
            // discarding near pixels, so the 10 km horizon stays unchanged.
            // drawChunks rebinds the chunk vertex buffer (binding 0 may still
            // hold the model vertices) and draws the canopy instances.
            drawChunks(wet ? wetCanopy : canopy, static_cast<uint32_t>(canopyChunks.size()),
                static_cast<uint32_t>(terrainChunks.size()));
        }
        mark(8);
        if (grass) {
            vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, grassPipeline);
            vkCmdDrawIndirect(cmd, frame.grass.handle, 0, 1, drawStride);
        }
        if (inlandEnabled()) {
            vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, inlandPipeline);
            vkCmdDraw(cmd, 4, 1, 0, 0);
        }
        if (wet) {
            vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, oceanPipeline);
            vkCmdDraw(cmd, 4, 1, 0, 0);
        }
        mark(11);
        // Reverse-Z depth == clear depth: shade only pixels without terrain/water.
        vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, skyPipeline);
        vkCmdDraw(cmd, 3, 1, 0, 0);
        if (view.scene[2] > 0.0f && position.y >= 1850.0f) {
            vkCmdBindPipeline(cmd,VK_PIPELINE_BIND_POINT_GRAPHICS,cloudPipeline);
            vkCmdDraw(cmd,3,1,0,0);
        }
        if (const uint32_t particles = weatherParticles()) {
            vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, weatherPipeline);
            vkCmdDraw(cmd, 6, particles, 0, 0);
        }
        if (showHud()) drawOverlay(frame, overlay, 0, panelBox(hud::width, hud::height, false));
        if (menuAvailable()) drawOverlay(frame, menu.overlay, 1, panelBox(menu.w(), menu.h(), true));
        vkCmdEndRendering(cmd);
    }
    void makeOffscreenTargets() {
        extent = {static_cast<uint32_t>(options.width), static_cast<uint32_t>(options.height)};
        setColorFormat(VK_FORMAT_R8G8B8A8_SRGB);
        rawImages.resize(frames.size());
        images.resize(frames.size());
        for (size_t i = 0; i < images.size(); ++i) {
            makeAttachment(rawImages[i], offscreenMemory[i], images[i].color, colorFormat,
                VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT, VK_IMAGE_ASPECT_COLOR_BIT);
            makeDepth(images[i]);
        }
    }
    bool draw(bool measure) {
        auto& frame = frames[slot];
        VK_CHECK(vkWaitForFences(device, 1, &frame.fence, VK_TRUE, UINT64_MAX));
        consumeGround(frame);
        updateContacts();
        stageContacts(frame);
        collect(slot);
        uint32_t i = static_cast<uint32_t>(slot);
        VkResult acquired = VK_SUCCESS;
        if (window) {
            acquired = vkAcquireNextImageKHR(device, swapchain, UINT64_MAX, frame.acquire, VK_NULL_HANDLE, &i);
            if (acquired == VK_ERROR_OUT_OF_DATE_KHR) {
                if (measure) throw std::runtime_error("Swapchain changed during benchmark; rerun without resizing");
                rebuildSwapchain();
                return false;
            }
            if (acquired != VK_SUBOPTIMAL_KHR) check(acquired, "Acquire swapchain image");
        }
        const auto recordStart = measure ? Clock::now() : Clock::time_point{};
        const auto& image = images[i];
        VK_CHECK(vkResetFences(device, 1, &frame.fence));
        VK_CHECK(vkResetCommandBuffer(frame.cmd, 0));
        VkCommandBufferBeginInfo begin{VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO};
        begin.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
        const auto cmd = frame.cmd;
        VK_CHECK(vkBeginCommandBuffer(cmd, &begin));
        const auto query = static_cast<uint32_t>(queryStride*slot);
        frame.timing = !queries ? Timing::None : measure ? Timing::Benchmark :
            showHud() && (hudFrames % 8 == 0) ? Timing::Hud : Timing::None;
        if (frame.timing != Timing::None) {
            vkCmdResetQueryPool(cmd, queries, query, options.profile && measure ? queryStride : 2);
            vkCmdWriteTimestamp2(cmd, VK_PIPELINE_STAGE_2_TOP_OF_PIPE_BIT, queries, query);
        }
        render(frame, image, rawImages[i]);
        if (window) {
            auto present = barrier(rawImages[i], VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL, VK_IMAGE_LAYOUT_PRESENT_SRC_KHR);
            present.srcStageMask = VK_PIPELINE_STAGE_2_COLOR_ATTACHMENT_OUTPUT_BIT;
            present.srcAccessMask = VK_ACCESS_2_COLOR_ATTACHMENT_WRITE_BIT;
            transition(cmd, std::span(&present, 1));
        }
        if (frame.timing != Timing::None) vkCmdWriteTimestamp2(cmd, VK_PIPELINE_STAGE_2_BOTTOM_OF_PIPE_BIT, queries, query+1);
        VK_CHECK(vkEndCommandBuffer(cmd));
        if (measure) recordTimes.push_back(std::chrono::duration<double, std::milli>(Clock::now() - recordStart).count());
        const VkPipelineStageFlags stage = VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT;
        VkSubmitInfo submit{VK_STRUCTURE_TYPE_SUBMIT_INFO};
        submit.commandBufferCount = 1;
        submit.pCommandBuffers = &cmd;
        if (window) {
            submit.waitSemaphoreCount = submit.signalSemaphoreCount = 1;
            submit.pWaitSemaphores = &frame.acquire;
            submit.pWaitDstStageMask = &stage;
            submit.pSignalSemaphores = &image.complete;
        }
        VK_CHECK(vkQueueSubmit(queue, 1, &submit, frame.fence));
        slot = (slot+1) % frames.size();
        if (!window) return true;
        VkPresentInfoKHR info{VK_STRUCTURE_TYPE_PRESENT_INFO_KHR};
        info.waitSemaphoreCount = info.swapchainCount = 1;
        info.pWaitSemaphores = &image.complete;
        info.pSwapchains = &swapchain;
        info.pImageIndices = &i;
        const auto result = vkQueuePresentKHR(queue, &info);
        if (result != VK_SUBOPTIMAL_KHR && result != VK_ERROR_OUT_OF_DATE_KHR) check(result, "Present swapchain image");
        if (result != VK_SUCCESS || acquired == VK_SUBOPTIMAL_KHR) {
            if (measure) throw std::runtime_error("Swapchain changed during benchmark; rerun without resizing");
            rebuildSwapchain();
        }
        return result != VK_ERROR_OUT_OF_DATE_KHR;
    }
    void writeCapture() {
        extent = {static_cast<uint32_t>(options.width), static_cast<uint32_t>(options.height)};
        setColorFormat(VK_FORMAT_R8G8B8A8_SRGB);
        makeAttachment(captureColor, captureMemory, captureTarget.color, colorFormat,
            VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT, VK_IMAGE_ASPECT_COLOR_BIT);
        makeDepth(captureTarget);
        const size_t pixels = size_t(extent.width) * extent.height;
        makeBuffer(readback, pixels * 4, VK_BUFFER_USAGE_TRANSFER_DST_BIT,
            VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
        if (options.captureView) setView(*options.captureView);
        else flyover(options.phase.value_or(0.0f));
        if (options.captureTime) sceneTime = *options.captureTime;
        if (walking) {
            auto& frame = frames.front();
            VkCommandBufferBeginInfo begin{VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO};
            begin.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
            VK_CHECK(vkResetCommandBuffer(frame.cmd,0));
            VK_CHECK(vkBeginCommandBuffer(frame.cmd,&begin));
            recordGround(frame,camera());
            VK_CHECK(vkEndCommandBuffer(frame.cmd));
            VkSubmitInfo submit{VK_STRUCTURE_TYPE_SUBMIT_INFO};
            submit.commandBufferCount = 1;
            submit.pCommandBuffers = &frame.cmd;
            VK_CHECK(vkQueueSubmit(queue,1,&submit,VK_NULL_HANDLE));
            VK_CHECK(vkQueueWaitIdle(queue));
            consumeGround(frame);
        }
        if (options.footsteps && walking) {
            const float dx = std::sin(yaw), dz = std::cos(yaw);
            contacts.seed(position.x + dx * 3.0f, walk.eye - WalkMotion::eyeHeight, position.z + dz * 3.0f,
                dx, dz, sceneTime, settings::weatherNormalized(options.config[settings::Weather]), 18);
        }
        stageContacts(frames.front());
        if (showHud()) {
            // Stable test glyphs and graph. No fake benchmark data in interactive mode.
            const int lod = options.config[settings::Lod];
            chunks::selectLeaves(position.x, position.z, chunks::tier(lod), terrainChunks);
            const auto triangles = static_cast<uint32_t>(terrainChunks.size()) * chunks::chunkTriangles;
            for (double fps : {122., 178., 144., 163., 140.})
                overlay.update(fps, 1.25, extent.width, extent.height, triangles,
                    1, options.config[settings::Seed], presentName(),walking,options.config[settings::Speed]);
        }
        if (menuAvailable()) menu.update(options.config);
        auto& frame = frames.front();
        const auto cmd = frame.cmd;
        VK_CHECK(vkResetFences(device, 1, &frame.fence));
        VK_CHECK(vkResetCommandBuffer(cmd, 0));
        VkCommandBufferBeginInfo begin{VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO};
        begin.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
        VK_CHECK(vkBeginCommandBuffer(cmd, &begin));
        render(frame, captureTarget, captureColor);
        auto copy = barrier(captureColor, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL,
            VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
        copy.srcStageMask = VK_PIPELINE_STAGE_2_COLOR_ATTACHMENT_OUTPUT_BIT;
        copy.srcAccessMask = VK_ACCESS_2_COLOR_ATTACHMENT_WRITE_BIT;
        copy.dstStageMask = VK_PIPELINE_STAGE_2_COPY_BIT;
        copy.dstAccessMask = VK_ACCESS_2_TRANSFER_READ_BIT;
        transition(cmd, std::span(&copy, 1));
        VkBufferImageCopy region{};
        region.imageSubresource = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1};
        region.imageExtent = {extent.width, extent.height, 1};
        vkCmdCopyImageToBuffer(cmd, captureColor, copy.newLayout, readback.handle, 1, &region);
        VkMemoryBarrier2 host{VK_STRUCTURE_TYPE_MEMORY_BARRIER_2};
        host.srcStageMask = VK_PIPELINE_STAGE_2_COPY_BIT;
        host.srcAccessMask = VK_ACCESS_2_TRANSFER_WRITE_BIT;
        host.dstStageMask = VK_PIPELINE_STAGE_2_HOST_BIT;
        host.dstAccessMask = VK_ACCESS_2_HOST_READ_BIT;
        VkDependencyInfo dependency{VK_STRUCTURE_TYPE_DEPENDENCY_INFO};
        dependency.memoryBarrierCount = 1;
        dependency.pMemoryBarriers = &host;
        vkCmdPipelineBarrier2(cmd, &dependency);
        VK_CHECK(vkEndCommandBuffer(cmd));
        VkSubmitInfo submit{VK_STRUCTURE_TYPE_SUBMIT_INFO};
        submit.commandBufferCount = 1;
        submit.pCommandBuffers = &cmd;
        VK_CHECK(vkQueueSubmit(queue, 1, &submit, frame.fence));
        VK_CHECK(vkWaitForFences(device, 1, &frame.fence, VK_TRUE, UINT64_MAX));
        std::vector<char> rgb(pixels * 3);
        void* mapped{};
        VK_CHECK(vkMapMemory(device, readback.memory, 0, VK_WHOLE_SIZE, 0, &mapped));
        const auto* rgba = static_cast<const char*>(mapped);
        for (size_t i = 0; i < pixels; ++i) std::memcpy(rgb.data() + 3*i, rgba + 4*i, 3);
        vkUnmapMemory(device, readback.memory);
        std::ofstream out(options.capture, std::ios::binary | std::ios::trunc);
        out << "P6\n" << extent.width << ' ' << extent.height << "\n255\n";
        out.write(rgb.data(), static_cast<std::streamsize>(rgb.size()));
        out.close();
        if (!out) throw std::runtime_error("Could not write " + options.capture);
        std::cout << "Captured " << extent.width << 'x' << extent.height << " to " << options.capture << '\n';
    }
public:
    explicit App(Options opts) : options(std::move(opts)), walking(options.walk) {
        options.config.set(settings::Hud, options.hud.value_or(!options.benchmark && options.capture.empty()));
        menu.open = options.captureMenu;
        for (auto action : options.menuActions) settingsAction(action);
    }
    ~App() {
        if (device) {
            vkDeviceWaitIdle(device);
            if (options.headless) {
                for (size_t i = 0; i < images.size(); ++i) {
                    dropTarget(images[i]);
                    vkDestroyImage(device, rawImages[i], nullptr);
                    vkFreeMemory(device, offscreenMemory[i], nullptr);
                }
            } else dropSwapchain();
            dropTarget(captureTarget);
            vkDestroyImage(device, captureColor, nullptr);
            vkFreeMemory(device, captureMemory, nullptr);
            destroyBuffer(readback);
            dropSsdmTargets();
            for (auto p : {ssdmTerrainPipeline, ssdmWetTerrainPipeline, ssdmPipeline, ssdmCopyPipeline})
                vkDestroyPipeline(device, p, nullptr);
            destroyBuffer(upload);
            destroyBuffer(indices);
            destroyBuffer(modelVertices);
            destroyBuffer(modelIndices);
            if (hudMapped) vkUnmapMemory(device, hudBuffer.memory);
            destroyBuffer(hudBuffer);
            vkDestroyPipeline(device, hudPipeline, nullptr);
            vkDestroyPipeline(device, oceanPipeline, nullptr);
            vkDestroyPipeline(device, inlandPipeline, nullptr);
            vkDestroyPipeline(device, skyPipeline, nullptr);
            vkDestroyPipeline(device, cloudPipeline, nullptr);
            vkDestroyPipeline(device, weatherPipeline, nullptr);
            vkDestroyPipeline(device, wetPipeline, nullptr);
            vkDestroyPipeline(device, pipeline, nullptr);
            vkDestroyPipeline(device, grassPlace, nullptr);
            vkDestroyPipeline(device, grassPipeline, nullptr);
            vkDestroyDescriptorPool(device, ssdmPool, nullptr);
            vkDestroySampler(device, ssdmSampler, nullptr);
            vkDestroyDescriptorSetLayout(device, ssdmSetLayout, nullptr);
            vkDestroyPipelineLayout(device, ssdmPipelineLayout, nullptr);
            for (auto p : {forestPlace, treePipeline, treeCards, groveCards, canopy, wetCanopy, modelPipeline}) vkDestroyPipeline(device, p, nullptr);
            vkDestroyDescriptorPool(device, grassPool, nullptr);
            vkDestroyDescriptorPool(device, walkPool, nullptr);
            vkDestroyDescriptorPool(device, contactPool, nullptr);
            vkDestroyPipeline(device, walkProbe, nullptr);
            vkDestroyPipelineLayout(device, computeLayout, nullptr);
            vkDestroyPipelineLayout(device, layout, nullptr);
            vkDestroyDescriptorSetLayout(device, grassLayout, nullptr);
            vkDestroyDescriptorSetLayout(device, contactLayout, nullptr);
            vkDestroyDescriptorPool(device, materialPool, nullptr);
            vkDestroyDescriptorSetLayout(device, materialLayout, nullptr);
            vkDestroySampler(device, materialSampler, nullptr);
            vkDestroyImageView(device, materialView, nullptr);
            vkDestroyImage(device, materialImage, nullptr);
            vkFreeMemory(device, materialMemory, nullptr);
            vkDestroySampler(device, modelSampler, nullptr);
            vkDestroyImageView(device, modelView, nullptr);
            vkDestroyImage(device, modelImage, nullptr);
            vkFreeMemory(device, modelMemory, nullptr);
            vkDestroySampler(device, modelHiSampler, nullptr);
            vkDestroyImageView(device, modelHiView, nullptr);
            vkDestroyImage(device, modelHiImage, nullptr);
            vkFreeMemory(device, modelHiMemory, nullptr);
            for (auto& frame : frames) {
                destroyBuffer(frame.grass);
                destroyBuffer(frame.chunks);
                if (frame.groundRead) vkUnmapMemory(device,frame.groundProbe.memory);
                destroyBuffer(frame.groundProbe);
                if (frame.contactMapped) vkUnmapMemory(device,frame.contact.memory);
                destroyBuffer(frame.contact);
                vkDestroySemaphore(device, frame.acquire, nullptr);
                vkDestroyFence(device, frame.fence, nullptr);
            }
            vkDestroyQueryPool(device, queries, nullptr);
            vkDestroyCommandPool(device, pool, nullptr);
            vkDestroyDevice(device, nullptr);
        }
        if (surface) vkDestroySurfaceKHR(instance, surface, nullptr);
        if (instance) vkDestroyInstance(instance, nullptr);
        if (window) glfwDestroyWindow(window);
        if (!options.offscreen()) glfwTerminate();
    }
    void run() {
        initDevice();
        makeTerrain();
        makeMaterials();
        makeModels();
        makeContacts();
        if ((window && !options.benchmark) || options.walk) makeWalkProbe();
        if (options.config[settings::Grass] > 0 || options.config[settings::Forest] > 0 || menuPrebuilds()) makeVegetation();
        if (showHud() || menuAvailable()) {
            makeBuffer(hudBuffer, frames.size() * frames.front().overlayVersion.size() * hudStride, VK_BUFFER_USAGE_VERTEX_BUFFER_BIT,
                VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
            VK_CHECK(vkMapMemory(device, hudBuffer.memory, 0, VK_WHOLE_SIZE, 0, &hudMapped));
        }
        if (!options.capture.empty()) { writeCapture(); return; }
        if (options.headless) makeOffscreenTargets();
        else if (!rebuildSwapchain()) return;
        const int lod = options.config[settings::Lod];
        chunks::selectLeaves(position.x, position.z, chunks::tier(lod), terrainChunks);
        std::cout << extent.width << 'x' << extent.height << ", "
            << terrainChunks.size() * chunks::chunkTriangles << " terrain triangles, 1 terrain draw, seed "
            << options.config[settings::Seed] << ", present mode " << presentName()
            << ", HUD " << (showHud() ? "on" : "off") << ", ocean " << (oceanEnabled() ? "on" : "off")
            << ", inland " << (inlandEnabled() ? "on" : "off")
            << ", forest " << options.config[settings::Forest] << ", groves " << options.config[settings::Groves] << ", grass " << options.config[settings::Grass]
            << ", clouds " << options.config[settings::Clouds] << ", weather " << options.config[settings::Weather]
            << ", materials " << options.config[settings::Materials] << '\n';
        if (options.captureView) setView(*options.captureView);
        else if (oceanEnabled() && !options.benchmark) setView({3050,140,1750,0.0f,-0.17f});
        else if (!options.benchmark) {
            const auto& config = options.config;
            const float y = config[settings::Seed] == 0 && config[settings::Foothills] == 100 ?
                5.0f : 2.0f + 10.33f*config[settings::Foothills]/100.0f;
            setView({6,y,-34,0.23f,-0.12f});
        }
        if (options.benchmark) {
            gpuTimes.reserve(options.benchmark);
            recordTimes.reserve(options.benchmark);
            if (options.profile) for (auto& times : passTimes) times.reserve(options.benchmark);
        }
        constexpr int warmup = 60;
        const auto epoch = Clock::now();
        auto tick = epoch, start = tick;
        int drawn = 0, warm = 0;
        while (!options.benchmark || drawn < options.benchmark) {
            if (window) {
                glfwPollEvents();
                if (glfwWindowShouldClose(window)) break;
            }
            const bool measure = options.benchmark && warm >= warmup;
            if (resized) {
                if (measure) throw std::runtime_error("Window resized during benchmark; rerun without resizing");
                if (!rebuildSwapchain()) break;
            }
            const auto now = Clock::now();
            if (options.benchmark) {
                if (options.captureView) sceneTime = float(drawn) * (1.0f / 60.0f);
                else flyover(float(drawn) / options.benchmark);
            } else {
                input(std::min(0.05f, std::chrono::duration<float>(now - tick).count()));
                // Contact ages and foliage rebound are session time even when
                // every visual weather/animation layer is disabled.
                sceneTime = std::chrono::duration<float>(now - epoch).count();
            }
            tick = now;
            if (showHud()) updateHud(now);
            if (menuAvailable()) menu.update(options.config);
            if (!draw(measure)) continue;
            if (showHud()) ++hudFrames;
            if (measure) ++drawn;
            else if (options.benchmark && ++warm == warmup) {
                VK_CHECK(vkQueueWaitIdle(queue));
                start = Clock::now();
            }
        }
        if (options.benchmark) {
            VK_CHECK(vkQueueWaitIdle(queue));
            const auto seconds = std::chrono::duration<double>(Clock::now() - start).count();
            if (drawn != options.benchmark) throw std::runtime_error("Benchmark interrupted");
            std::cout << drawn << " frames, " << drawn / seconds << (options.headless ?
                " offscreen FPS (no presentation or readback)\n" : " submitted FPS (not display refresh)\n");
            for (size_t i = 0; i < frames.size(); i++) collect(i);
            const auto summarize = [](const char* label, std::vector<double>& values) {
                if (values.empty()) return;
                std::sort(values.begin(), values.end());
                std::cout << label << ": p50 " << values[values.size()/2] << " ms, p95 "
                    << values[(values.size()-1)*95/100] << " ms (" << values.size() << " samples)\n";
            };
            summarize("GPU frame time", gpuTimes);
            summarize("CPU command preparation/recording (excludes fence, acquire, submit, present)", recordTimes);
            if (options.profile) {
                constexpr std::array stages{"Placement", "Tree meshes", "Terrain", "Screen-space relief", "Tree impostors", "Grove impostors", "Horizon canopy", "Grass and water", "Sky, overlay and end"};
                std::cout << "GPU intervals (diagnostic markers can affect overlap):\n";
                for (size_t i = 0; i < stages.size(); ++i) summarize(stages[i],passTimes[i]);
            }
        }
    }
};
}

int main(int argc, char** argv) try {
    Options options;
    for (int n = 1; n < argc; n++) {
        const std::string_view flag{argv[n]};
        const auto integer = [&](int low, int high) {
            if (++n == argc) throw std::runtime_error("Missing value for " + std::string(flag));
            size_t used{};
            const std::string value{argv[n]};
            const int number = std::stoi(value, &used);
            if (used != value.size() || number < low || number > high) throw std::runtime_error("Invalid value for " + std::string(flag));
            return number;
        };
        const auto real = [&](float low, float high) {
            if (++n == argc) throw std::runtime_error("Missing value for " + std::string(flag));
            size_t used{};
            const std::string value{argv[n]};
            const float number = std::stof(value, &used);
            if (used != value.size() || !std::isfinite(number) || number < low || number > high)
                throw std::runtime_error("Invalid value for " + std::string(flag));
            return number;
        };
        if (flag == "--help") {
            std::cout << "kyzen-native [--width N] [--height N] [--gpu N] [--vsync] [--seed N]\n"
                "             [--horizon-haze PERCENT] [--benchmark FRAMES [--headless] [--profile]] [--hud | --no-hud]\n"
                "             [--ocean] [--walk] [--set KEY VALUE] [--view X Y Z YAW PITCH]\n"
                "             [--capture FILE.ppm [--phase 0..1] [--time SECONDS] [--footsteps]\n"
                "             [--settings-menu] [--menu-action toggle|up|down|left|right]]\n"
                "Capture is offscreen; view angles are radians. Tab opens Engine Settings, F3/H toggles stats.\n"
                "Click to look; F switches walk/fly; wheel adjusts fly speed. WASD moves, Shift boosts, Escape releases cursor.\n";
            for (const auto& spec : settings::specs) std::cout << spec.key << ' ' << spec.min << ".." << spec.max << '\n';
            return 0;
        }
        if (flag == "--width") options.width = integer(64, 8192);
        else if (flag == "--height") options.height = integer(64, 8192);
        else if (flag == "--gpu") options.gpu = integer(0, 255);
        else if (flag == "--benchmark") options.benchmark = integer(1, 100000);
        else if (flag == "--headless") options.headless = true;
        else if (flag == "--profile") options.profile = true;
        else if (flag == "--seed") options.config.set(settings::Seed, integer(0, 999));
        else if (flag == "--capture") {
            if (++n == argc || !*argv[n]) throw std::runtime_error("Missing capture filename");
            options.capture = argv[n];
        } else if (flag == "--phase") options.phase = real(0, 1);
        else if (flag == "--time") options.captureTime = real(0, 100000);
        else if (flag == "--ocean") options.config.set(settings::Ocean, 1);
        else if (flag == "--walk") options.walk = true;
        else if (flag == "--footsteps") options.footsteps = true;
        else if (flag == "--settings-menu") options.captureMenu = true;
        else if (flag == "--menu-action") {
            if (++n == argc) throw std::runtime_error("Missing action for --menu-action");
            options.menuActions.emplace_back(argv[n]);
        } else if (flag == "--set") {
            if (++n == argc) throw std::runtime_error("Missing --set key");
            if (std::string_view(argv[n]) == "detail") {
                constexpr std::array legacyLod{15,55,90};
                options.config.set(settings::Lod,legacyLod[integer(0,2)]);
                continue;
            }
            const auto key = settings::find(argv[n]);
            if (!key) throw std::runtime_error("Unknown setting: " + std::string(argv[n]));
            const auto& spec = settings::specs[*key];
            const int value = integer(spec.min, spec.max);
            if (*key == settings::Hud) options.hud = value != 0;
            else options.config.set(*key, value);
            if (*key == settings::Weather) options.weatherExplicit = true;
        }
        else if (flag == "--view") options.captureView = std::array{
            real(-1000000, 1000000), real(-1000000, 1000000), real(-1000000, 1000000), real(-1000, 1000), real(-1.55f, 1.55f)};
        else if (flag == "--hud") options.hud = true;
        else if (flag == "--no-hud") options.hud = false;
        else if (flag == "--horizon-haze") options.config.set(settings::Haze, integer(0, 100));
        else if (flag == "--vsync") options.vsync = true;
        else throw std::runtime_error("Unknown argument: " + std::string(flag));
    }
    if (!options.capture.empty() && (options.benchmark || options.vsync || (options.phase && options.captureView)))
        throw std::runtime_error("Capture cannot be combined with benchmark/vsync or both camera options");
    if (options.footsteps) {
        if (options.capture.empty() || options.benchmark)
            throw std::runtime_error("--footsteps is a deterministic offscreen capture fixture and requires --capture");
        options.walk = true;
        // Footprints are surfaced by settled snow. Unless the caller asked for
        // a specific weather event (including clear), make the flat fixture
        // visibly snowy so the seeded trail is inspectable.
        if (!options.weatherExplicit && options.config[settings::Weather] == 0)
            options.config.set(settings::Weather, 100);
    }
    if (options.walk && options.benchmark) throw std::runtime_error("--walk cannot be used with a benchmark");
    if (options.profile && !options.benchmark) throw std::runtime_error("--profile requires --benchmark");
    if (options.headless && (!options.benchmark || options.vsync))
        throw std::runtime_error("--headless requires --benchmark and does not present frames");
    if (options.benchmark && !options.headless && options.captureView)
        throw std::runtime_error("Use --headless to benchmark a fixed --view");
    if (options.capture.empty() && (options.phase || options.captureTime || options.captureMenu || !options.menuActions.empty()))
        throw std::runtime_error("Phase, time and menu fixture options require --capture");
    App(std::move(options)).run();
    return 0;
} catch (const std::exception& error) {
    std::cerr << "Kyzen Native: " << error.what() << '\n';
    return 1;
}
