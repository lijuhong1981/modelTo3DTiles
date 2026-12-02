const fsExtra = require("fs-extra");
const path = require("path");
const defined = require("./defined");
import { FBXLoader } from "./loaders/FBXLoader.js";

module.exports = loadFBX;

/**
 * 加载FBX文件并统一转换为threejs的Y-up朝向
 * （GLB内容按glTF的Y-up规范导出，Cesium渲染时会自动转换为Z-up）
 * @param {string} inputPath
 * @param {object} options
 * @returns {Promise<Group>}
 */
async function loadFBX(inputPath, options) {
    console.time('loadFBXTime');
    const buffer = await fsExtra.readFile(inputPath);
    const dirPath = path.dirname(inputPath);
    // 不能直接传 buffer.buffer：小文件可能来自 Node 的 Buffer 内存池，
    // buffer 只是池的子视图，把整个池交给 FBXLoader 会读到多余字节
    const arrayBuffer = (buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength)
        ? buffer.buffer
        : buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    const scene = new FBXLoader().parse(arrayBuffer, dirPath);
    // 优先使用用户指定的向上轴，否则使用FBX文件GlobalSettings声明的UpAxis
    const upAxis = defined(options.inputUpAxis) ? options.inputUpAxis : (scene.userData.upAxis || "Y");
    console.log('FBX UpAxis:', upAxis);
    switch (upAxis) {
        case "Z":
            scene.rotateX(-Math.PI / 2); // 顶部+z → +y
            break;
        case "-Z":
            scene.rotateX(Math.PI / 2);
            break;
        case "X":
            scene.rotateZ(Math.PI / 2); // 顶部+x → +y
            break;
        case "-X":
            scene.rotateZ(-Math.PI / 2);
            break;
    }
    normalizeFbxUvOrientation(scene);
    console.timeEnd('loadFBXTime');
    return scene;
};

// 需要翻转朝向的贴图槽位
const TEXTURE_SLOTS = ['map', 'normalMap', 'emissiveMap', 'aoMap', 'specularMap',
    'alphaMap', 'bumpMap', 'displacementMap', 'lightMap', 'metalnessMap', 'roughnessMap'];

/**
 * 把 FBX 的 UV/贴图朝向统一到 glTF 约定。
 *
 * FBX 的 UV 原点在左下（v-up），three 通过 Texture.flipY=true 在贴图上翻传来正确渲染；
 * 但本工具的 GLTFExporter 导出时并不会执行 flipY（canvas 翻转逻辑被移除），
 * 若原样导出，glTF 会按 v-down 采样，贴图整体上下翻转。
 *
 * 这里把几何体 UV 的 V 取反（v' = 1 - v，与 flipY 在任意 wrap 模式下等价），
 * 并把贴图 flipY 置 false，使 UV 与导出的未翻转图片共同符合 glTF 约定；
 * 纹理图集路径据此也走统一的 vv = v 映射。
 * @param {import("three").Group} scene
 */
function normalizeFbxUvOrientation(scene) {
    const flippedGeometries = new Set();
    const textures = new Set();
    scene.traverse(object => {
        if (!object.isMesh)
            return;
        const geometry = object.geometry;
        if (geometry && !flippedGeometries.has(geometry)) {
            flippedGeometries.add(geometry);
            flipGeometryUvs(geometry);
        }
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        materials.forEach(material => {
            if (!material)
                return;
            TEXTURE_SLOTS.forEach(slot => {
                if (material[slot])
                    textures.add(material[slot]);
            });
        });
    });
    textures.forEach(texture => {
        texture.flipY = false;
    });
};

/**
 * 翻转几何体所有 UV 集合的 V 分量。
 * @param {import("three").BufferGeometry} geometry
 */
function flipGeometryUvs(geometry) {
    for (const name in geometry.attributes) {
        if (name !== 'uv' && !/^uv\d+$/.test(name))
            continue;
        const attribute = geometry.attributes[name];
        if (attribute.itemSize !== 2)
            continue;
        if (attribute.isBufferAttribute) {
            const array = attribute.array;
            for (let i = 1; i < array.length; i += 2)
                array[i] = 1 - array[i];
        } else {
            for (let i = 0; i < attribute.count; i++)
                attribute.setY(i, 1 - attribute.getY(i));
        }
        attribute.needsUpdate = true;
    }
};
