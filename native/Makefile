CXX ?= c++
CXXFLAGS ?= -O3 -DNDEBUG -flto
CPPFLAGS += -Ibuild/deps/vulkan/include -Ibuild/deps/glfw/include -Ibuild
SHADERC_LIB ?= -l:libshaderc_shared.so.1
GLFW_LIB ?= -l:libglfw.so.3
VULKAN_LIB ?= -l:libvulkan.so.1

.PHONY: all check check-render clean bake-models
all: build/kyzen-native

check: build/check-clipmap build/check-settings
	build/check-clipmap
	build/check-settings

check-render: build/kyzen-native
	node tools/check-render.mjs

build/check-settings: tools/check-settings.cpp src/settings.hpp src/hud.hpp src/walk-motion.hpp src/contact-trail.hpp
	mkdir -p $(@D)
	$(CXX) -std=c++20 -O2 -Wall -Wextra -Wpedantic -Isrc $< -o $@

build/check-clipmap: tools/check-clipmap.cpp src/terrain-chunks.hpp src/clipmap.hpp src/tree-mesh.hpp
	mkdir -p $(@D)
	$(CXX) -std=c++20 -O2 -Wall -Wextra -Wpedantic -Isrc $< -o $@

build/deps/vulkan/.ready:
	./tools/fetch-headers.sh "$(@D)" KhronosGroup/Vulkan-Headers v1.3.296

build/deps/glfw/.ready:
	./tools/fetch-headers.sh "$(@D)" glfw/glfw 3.4

build/deps/shaderc/.ready:
	./tools/fetch-headers.sh "$(@D)" google/shaderc v2024.4

build/compile-shaders: tools/compile-shaders.cpp build/deps/shaderc/.ready
	$(CXX) -std=c++20 -O2 -Ibuild/deps/shaderc/libshaderc/include $< $(SHADERC_LIB) -o $@

build/shaders.hpp: build/compile-shaders $(wildcard shaders/*)
	build/compile-shaders > $@.tmp && mv $@.tmp $@

build/material-assets.o: src/material-assets.S assets/materials.rgba assets/grove-impostors.rgba assets/broadleaf.rgba assets/grove-outer.rgba
	mkdir -p $(@D)
	$(CC) -c $< -o $@

build/model-assets.o: src/model-assets.S assets/models.kzb
	mkdir -p $(@D)
	$(CC) -c $< -o $@

bake-models:
	python3 tools/bake-models.py

build/kyzen-native: src/main.cpp src/models.hpp src/terrain-chunks.hpp src/clipmap.hpp src/contact-trail.hpp src/hud.hpp src/settings.hpp src/tree-mesh.hpp src/walk-motion.hpp build/shaders.hpp build/material-assets.o build/model-assets.o build/deps/vulkan/.ready build/deps/glfw/.ready
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -std=c++20 -Wall -Wextra -Wpedantic -Wno-missing-field-initializers $< build/material-assets.o build/model-assets.o $(LDFLAGS) $(GLFW_LIB) $(VULKAN_LIB) -o $@

clean:
	rm -rf build
