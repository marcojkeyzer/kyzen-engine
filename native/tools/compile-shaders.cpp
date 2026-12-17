#include <shaderc/shaderc.hpp>
#include <fstream>
#include <iostream>
#include <iterator>
#include <stdexcept>
#include <string>
#include <filesystem>
#include <memory>

namespace {
class LocalIncludes : public shaderc::CompileOptions::IncluderInterface {
    struct Include {
        std::string path, contents;
        shaderc_include_result result{};
    };
public:
    shaderc_include_result* GetInclude(const char* name, shaderc_include_type, const char* requester, size_t) override {
        auto inc = std::make_unique<Include>();
        inc->path = (std::filesystem::path(requester).parent_path() / name).string();
        std::ifstream stream(inc->path);
        if (stream) inc->contents.assign(std::istreambuf_iterator<char>{stream}, {});
        else {
            inc->contents = "cannot open " + inc->path;
            inc->path.clear();
        }
        inc->result = {inc->path.data(), inc->path.size(), inc->contents.data(), inc->contents.size(), inc.get()};
        return &inc.release()->result;
    }
    void ReleaseInclude(shaderc_include_result* result) override { delete static_cast<Include*>(result->user_data); }
};
}

int main() try {
    shaderc::Compiler compiler;
    shaderc::CompileOptions options;
    options.SetTargetEnvironment(shaderc_target_env_vulkan, shaderc_env_version_vulkan_1_3);
    // Literal compute workgroup size does not need optional maintenance4 / LocalSizeId.
    options.SetTargetSpirv(shaderc_spirv_version_1_5);
    // Performance optimization fully inlines and unrolls the terrain/vegetation
    // probe chains, which made compute SPIR-V enormous (forestCompute was 4.31
    // MB) and blew up llvmpipe's SPIR-V/NIR compile time. Graphics shaders keep
    // the performance level; compute shaders stay at zero so the shader compiler
    // does not expand those nested terrain and vegetation probe loops.
    options.SetOptimizationLevel(shaderc_optimization_level_performance);
    options.SetIncluder(std::make_unique<LocalIncludes>());
    auto compile = [&](const char* file, const char* name, shaderc_shader_kind kind) {
        std::ifstream stream(file);
        if (!stream) throw std::runtime_error(std::string("cannot open ") + file);
        const std::string source{std::istreambuf_iterator<char>{stream}, {}};
        options.SetOptimizationLevel(kind == shaderc_compute_shader
            ? shaderc_optimization_level_zero : shaderc_optimization_level_performance);
        const auto result = compiler.CompileGlslToSpv(source, kind, file, options);
        if (result.GetCompilationStatus() != shaderc_compilation_status_success)
            throw std::runtime_error(result.GetErrorMessage());
        std::cout << "inline constexpr std::uint32_t " << name << "[] = {\n";
        unsigned column = 0;
        for (auto word : result) {
            std::cout << word << "u,";
            if (++column % 8 == 0) std::cout << '\n';
        }
        std::cout << "\n};\n";
    };
    std::cout << "#pragma once\n#include <cstdint>\n";
    compile("shaders/terrain.vert", "terrainVertex", shaderc_vertex_shader);
    compile("shaders/terrain.frag", "terrainFragment", shaderc_fragment_shader);
    compile("shaders/walk.comp", "walkCompute", shaderc_compute_shader);
    compile("shaders/grass.comp", "grassCompute", shaderc_compute_shader);
    compile("shaders/forest.comp", "forestCompute", shaderc_compute_shader);
    compile("shaders/tree.vert", "treeVertex", shaderc_vertex_shader);
    compile("shaders/tree.frag", "treeFragment", shaderc_fragment_shader);
    compile("shaders/tree-model.vert", "treeModelVertex", shaderc_vertex_shader);
    compile("shaders/tree-model.frag", "treeModelFragment", shaderc_fragment_shader);
    compile("shaders/tree-card.vert", "treeCardVertex", shaderc_vertex_shader);
    compile("shaders/tree-card.frag", "treeCardFragment", shaderc_fragment_shader);
    compile("shaders/grove-card.vert", "groveCardVertex", shaderc_vertex_shader);
    compile("shaders/grove-card.frag", "groveCardFragment", shaderc_fragment_shader);
    compile("shaders/canopy.frag", "canopyFragment", shaderc_fragment_shader);
    compile("shaders/grass.vert", "grassVertex", shaderc_vertex_shader);
    compile("shaders/grass.frag", "grassFragment", shaderc_fragment_shader);
    compile("shaders/sky.vert", "skyVertex", shaderc_vertex_shader);
    compile("shaders/sky.frag", "skyFragment", shaderc_fragment_shader);
    compile("shaders/cloud-overlay.frag", "cloudOverlayFragment", shaderc_fragment_shader);
    compile("shaders/weather.vert", "weatherVertex", shaderc_vertex_shader);
    compile("shaders/weather.frag", "weatherFragment", shaderc_fragment_shader);
    compile("shaders/ocean.vert", "oceanVertex", shaderc_vertex_shader);
    compile("shaders/ocean.frag", "oceanFragment", shaderc_fragment_shader);
    compile("shaders/inland-water.vert", "inlandVertex", shaderc_vertex_shader);
    compile("shaders/inland-water.frag", "inlandFragment", shaderc_fragment_shader);
    compile("shaders/hud.vert", "hudVertex", shaderc_vertex_shader);
    compile("shaders/hud.frag", "hudFragment", shaderc_fragment_shader);
    // Screen-space displaced terrain (frozen host/shader contract): the
    // capture variant of terrain.frag writes terrain colour to location 0
    // and biome weights to location 1. Compile it LAST with the macro set
    // on the shared options object — its custom includer is owned by those
    // options, so a copied CompileOptions would lose the #include callback.
    options.AddMacroDefinition("KYZEN_SSDM_CAPTURE", "1");
    compile("shaders/terrain.frag", "terrainCaptureFragment", shaderc_fragment_shader);
    compile("shaders/ssdm.vert", "ssdmVertex", shaderc_vertex_shader);
    compile("shaders/ssdm.frag", "ssdmFragment", shaderc_fragment_shader);
    compile("shaders/ssdm-copy.frag", "ssdmCopyFragment", shaderc_fragment_shader);
} catch (const std::exception& error) {
    std::cerr << error.what() << '\n';
    return 1;
}
