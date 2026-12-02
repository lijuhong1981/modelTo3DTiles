'use strict';
import { ClampToEdgeWrapping, Texture } from "three";
const defined = require("./defined");

const ATLAS_MAX_SIZE = 2048;
// 网格单元间不留padding（保证页尺寸为2的幂，避免Cesium将NPOT纹理放大到下一2次幂），
// 靠UV向内收缩ATLAS_INSET像素防止相邻贴图渗色
const ATLAS_INSET = 2;

// 惰性加载sharp（原生模块,exe环境可能未随附）：仅在需要图像处理时才require
let sharpModule = null;
function getSharp() {
    if (!sharpModule) {
        try {
            sharpModule = require("sharp");
        } catch (e) {
            throw new Error("图像处理模块sharp不可用(--textureAtlas/--resampleTextures需要)。独立exe未内置sharp原生库,请改用npm安装方式运行: npm install -g @lijuhong1981/modelto3dtiles");
        }
    }
    return sharpModule;
};

// glTF 可承载的位图格式（Draco/gltf-pipeline/Cesium 均不认 TIFF/BMP/TGA 等）
const GLTF_SUPPORTED_IMAGE_MIME = new Set(['image/png', 'image/jpeg']);
// 需要参与格式归一化的贴图槽位
const FORMAT_TEXTURE_SLOTS = ['map', 'normalMap', 'emissiveMap', 'aoMap', 'specularMap',
    'alphaMap', 'bumpMap', 'displacementMap', 'lightMap', 'metalnessMap', 'roughnessMap'];

/**
 * 归一化贴图格式：把 glTF 不支持的图片（如 FBX 内嵌的 TIFF/BMP/TGA/WebP）转为 PNG。
 * 这些格式若原样导出，gltf-pipeline 会在读取图片头时抛错（进而误伤 Draco），
 * 加载端也无法解码。仅在遇到不支持格式时才惰性加载 sharp。
 * @param {import("three").Scene} scene
 * @returns {Promise<{converted:number}>}
 */
async function normalizeTextureFormats(scene) {
    const textures = new Set();
    scene.traverse(o => {
        if (!o.isMesh || !defined(o.material))
            return;
        const materials = Array.isArray(o.material) ? o.material : [o.material];
        materials.forEach(material => {
            FORMAT_TEXTURE_SLOTS.forEach(slot => {
                if (material[slot])
                    textures.add(material[slot]);
            });
        });
    });
    let converted = 0;
    const tasks = [];
    textures.forEach(texture => {
        const blob = getMaterialImageBlob(texture);
        if (!blob)
            return;
        tasks.push((async () => {
            // 只读文件头做格式判断，避免为检测格式而把整张贴图读入内存
            const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
            const declaredMime = (texture.image && texture.image.mimeType) || texture.userData.mimeType;
            const actualMime = detectImageMime(head) || declaredMime;
            if (GLTF_SUPPORTED_IMAGE_MIME.has(actualMime)) {
                // 声明格式与实际不符时同步修正（gltf-pipeline 也会按魔数修正，这里提前统一）
                if (declaredMime !== actualMime) {
                    texture.userData.mimeType = actualMime;
                    if (texture.image && typeof texture.image === 'object')
                        texture.image.mimeType = actualMime;
                }
                return;
            }
            const bytes = Buffer.from(await blob.arrayBuffer());
            const png = await getSharp()(bytes).png().toBuffer();
            texture.image = {
                name: (texture.image && texture.image.name) || texture.name || '',
                data: new Blob([png], { type: 'image/png' }),
                mimeType: 'image/png',
            };
            texture.userData.mimeType = 'image/png';
            converted++;
            console.warn('贴图格式 ' + (actualMime || 'unknown') + ' 不受 glTF 支持，已转为 PNG: ' + (texture.name || '(未命名)'));
        })());
    });
    await Promise.all(tasks);
    return { converted };
};

/**
 * 按文件魔数识别图片格式。
 * @param {Buffer} bytes
 * @returns {string|null}
 */
function detectImageMime(bytes) {
    if (bytes.length < 12)
        return null;
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
        return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
        return 'image/jpeg';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
        return 'image/gif';
    if (bytes[0] === 0x42 && bytes[1] === 0x4d)
        return 'image/bmp';
    if ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00)
        || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
        return 'image/tiff';
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50)
        return 'image/webp';
    if (bytes[0] === 0xab && bytes[1] === 0x4b && bytes[2] === 0x54 && bytes[3] === 0x58)
        return 'image/ktx2';
    if (bytes[0] === 0x44 && bytes[1] === 0x44 && bytes[2] === 0x53 && bytes[3] === 0x20)
        return 'image/vnd-ms.dds';
    return null;
};

/**
 * 纹理图集优化：将"可合并材质"的baseColor贴图合成为图集页并重映射UV，
 * 使原本仅贴图不同的材质共享同一材质对象，从而被processScene按材质合并，
 * 减少每个瓦片的图元数（draw call）。
 *
 * 参与条件（不满足的材质保持原样）：
 * - MeshStandardMaterial，仅有map贴图，无其他贴图槽位；
 * - 使用该材质的所有mesh都有uv且uv范围在[0,1]内（REPEAT贴图实际未平铺）；
 * - 贴图尺寸不超过图集页上限。
 *
 * @param {import("three").Scene} scene
 * @returns {Promise<{mergedMaterials: number, atlasMaterials: number, pages: number, skippedMaterials: number, skippedTextures: number}>}
 */
async function buildTextureAtlas(scene) {
    // 1. 收集候选材质与贴图使用关系
    const materialInfos = new Map(); // material -> {textures: Set, unsafe: string}
    const meshMaterials = []; // [{mesh, material}]
    scene.traverse(o => {
        if (!o.isMesh || !defined(o.material) || Array.isArray(o.material))
            return;
        const material = o.material;
        meshMaterials.push({ mesh: o, material });
        if (materialInfos.has(material))
            return;
        const info = { textures: new Set(), unsafe: null };
        const otherSlots = ['normalMap', 'emissiveMap', 'aoMap', 'metalnessMap', 'roughnessMap',
            'alphaMap', 'bumpMap', 'displacementMap', 'lightMap', 'specularMap'];
        if (!defined(material.map))
            info.unsafe = '无baseColor贴图';
        else if (otherSlots.some(slot => defined(material[slot])))
            info.unsafe = '存在其他贴图槽位';
        else if (hasTextureTransform(material.map))
            // 贴图自身带 offset/repeat/rotation：UV 属性可能仍在[0,1]，但实际采样是平铺的，
            // 进入图集后无法用简单缩放表达，保持原材质由导出器的 KHR_texture_transform 承载
            info.unsafe = '贴图存在UV变换(offset/repeat/rotation)';
        else if (!getMaterialImageBlob(material.map))
            info.unsafe = '贴图数据不可读';
        materialInfos.set(material, info);
    });
    // uv范围检查：材质被任何超界mesh使用即排除
    const uvRangeCache = new Map(); // geometry -> {minU, maxU, minV, maxV}
    meshMaterials.forEach(({ mesh, material }) => {
        const info = materialInfos.get(material);
        if (info.unsafe || !mesh.geometry.attributes.uv) {
            if (!info.unsafe && !mesh.geometry.attributes.uv)
                info.unsafe = '几何体无uv';
            return;
        }
        let range = uvRangeCache.get(mesh.geometry);
        if (!range) {
            const uv = mesh.geometry.attributes.uv;
            let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
            for (let i = 0; i < uv.count; i++) {
                const u = uv.getX(i), v = uv.getY(i);
                if (u < minU) minU = u;
                if (u > maxU) maxU = u;
                if (v < minV) minV = v;
                if (v > maxV) maxV = v;
            }
            range = { minU, maxU, minV, maxV };
            uvRangeCache.set(mesh.geometry, range);
        }
        const eps = 1e-3;
        if (range.minU < -eps || range.minV < -eps || range.maxU > 1 + eps || range.maxV > 1 + eps)
            info.unsafe = 'uv超出[0,1]（平铺贴图）';
    });

    // 2. 按“除贴图外的材质参数”分组（含材质类型与类型专属参数），组内材质仅map不同
    const groups = new Map(); // key -> {flipY, material, materials: []}
    for (const [material, info] of materialInfos) {
        if (info.unsafe)
            continue;
        const key = [
            material.type,
            material.map.flipY ? 1 : 0,
            material.color.getHexString(),
            material.opacity, material.transparent, material.alphaTest,
            material.side, material.vertexColors, material.flatShading,
            material.emissive ? material.emissive.getHexString() : '',
            defined(material.emissiveIntensity) ? material.emissiveIntensity : '',
            defined(material.metalness) ? material.metalness : '',
            defined(material.roughness) ? material.roughness : '',
            defined(material.shininess) ? material.shininess : '',
            material.specular ? material.specular.getHexString() : '',
        ].join('|');
        if (!groups.has(key))
            groups.set(key, { flipY: material.map.flipY, material, materials: [] });
        groups.get(key).materials.push(material);
    }

    // 3. 每组：读取贴图、拼页、生成图集材质与UV映射
    const textureRects = new Map(); // material -> {material, rect, pageWidth, pageHeight, flipY}
    // 注：必须以“材质”为键。同一张贴图可能被参数不同的多个材质复用（分属不同分组/图集页），
    // 以贴图为键会被后写覆盖，导致先处理的材质被换成另一组的图集材质与UV
    let pages = 0, atlasMaterials = 0, skippedTextures = 0, resizedTextures = 0, normalizedTextures = 0;
    let mergedMaterials = 0;
    for (const group of groups.values()) {
        if (group.materials.length < 2)
            continue;
        // 组内去重贴图对象并读取图像
        const textures = [];
        group.materials.forEach(m => {
            if (!textures.includes(m.map))
                textures.push(m.map);
        });
        const metas = await Promise.all(textures.map(async texture => {
            const bytes = Buffer.from(await getMaterialImageBlob(texture).arrayBuffer());
            const metadata = await getSharp()(bytes).metadata();
            let width = metadata.width, height = metadata.height, data = bytes;
            // 非2次幂贴图按最近2次幂重采样后参与图集：
            // 不处理的话Cesium加载时也会将其放大到下一2次幂（画质更差且无法进图集）
            const targetWidth = Math.min(nearestPowerOfTwo(width), ATLAS_MAX_SIZE);
            const targetHeight = Math.min(nearestPowerOfTwo(height), ATLAS_MAX_SIZE);
            if (targetWidth !== width || targetHeight !== height) {
                data = await getSharp()(bytes)
                    .resize(targetWidth, targetHeight, { fit: 'fill', kernel: 'lanczos3' })
                    .png().toBuffer();
                width = targetWidth;
                height = targetHeight;
                resizedTextures++;
            }
            return { texture, bytes: data, width, height };
        }));
        const packable = metas.filter(m => m.width <= ATLAS_MAX_SIZE && m.height <= ATLAS_MAX_SIZE);
        skippedTextures += metas.length - packable.length;
        if (packable.length < 2)
            continue;
        // 按精确尺寸分桶，桶内以网格铺满2的幂页：页宽高 = 纹理尺寸×每边格数（均为2的幂）
        const sizeClasses = new Map(); // "w×h" -> [meta]
        packable.forEach(meta => {
            const key = meta.width + '×' + meta.height;
            if (!sizeClasses.has(key)) sizeClasses.set(key, []);
            sizeClasses.get(key).push(meta);
        });
        const packedPages = []; // {width, height, items: [{meta, x, y}]}
        for (const metasOfClass of sizeClasses.values()) {
            const cellW = metasOfClass[0].width, cellH = metasOfClass[0].height;
            // 每边格数取2的幂：在满足页尺寸上限的前提下尽量容纳全部
            let cellsPerSide = 1;
            while (cellsPerSide * 2 <= ATLAS_MAX_SIZE / cellW
                && cellsPerSide * 2 <= ATLAS_MAX_SIZE / cellH
                && cellsPerSide * cellsPerSide < metasOfClass.length) {
                cellsPerSide *= 2;
            }
            const capacity = cellsPerSide * cellsPerSide;
            const pageCount = Math.ceil(metasOfClass.length / capacity);
            for (let p = 0; p < pageCount; p++) {
                const page = { width: cellW * cellsPerSide, height: cellH * cellsPerSide, items: [] };
                metasOfClass.slice(p * capacity, (p + 1) * capacity).forEach((meta, i) => {
                    page.items.push({ meta, x: (i % cellsPerSide) * cellW, y: Math.floor(i / cellsPerSide) * cellH });
                });
                packedPages.push(page);
            }
        }
        // 生成每页的图集材质与贴图
        for (const page of packedPages) {
            const pageWidth = page.width, pageHeight = page.height;
            const compositeInputs = page.items.map(item => ({ input: item.meta.bytes, left: item.x, top: item.y }));
            // 源全为jpg且材质不透明时页输出jpeg（体积远小于无损png），否则png保留alpha
            const needAlpha = group.material.transparent
                || page.items.some(item => item.meta.texture.image.mimeType === 'image/png');
            const mimeType = needAlpha ? 'image/png' : 'image/jpeg';
            let pageBytes;
            if (needAlpha) {
                pageBytes = await getSharp()({
                    create: { width: pageWidth, height: pageHeight, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
                }).composite(compositeInputs).png({ compressionLevel: 9 }).toBuffer();
            } else {
                pageBytes = await getSharp()({
                    create: { width: pageWidth, height: pageHeight, channels: 3, background: { r: 0, g: 0, b: 0 } },
                }).composite(compositeInputs).jpeg({ quality: 90 }).toBuffer();
            }
            const atlasTexture = new Texture({
                name: 'atlas-' + (pages + 1),
                data: new Blob([pageBytes], { type: mimeType }),
                mimeType: mimeType,
            });
            atlasTexture.name = 'atlas-' + (pages + 1);
            atlasTexture.wrapS = atlasTexture.wrapT = ClampToEdgeWrapping;
            atlasTexture.flipY = group.flipY;
            atlasTexture.userData.mimeType = mimeType;
            // 克隆组内源材质并替换贴图：与源材质同类型同参数，后续材质标准化流程照常处理
            const source = group.material;
            const atlasMaterial = source.clone();
            atlasMaterial.name = source.name ? source.name + '-atlas' : 'atlas-' + (pages + 1);
            atlasMaterial.map = atlasTexture;
            atlasMaterials++;
            pages++;
            page.items.forEach(item => {
                const rect = {
                    material: atlasMaterial,
                    rect: { x: item.x, y: item.y, width: item.meta.width, height: item.meta.height },
                    pageWidth, pageHeight,
                    flipY: group.flipY,
                };
                // 只把“使用该贴图”的本组材质映射到该格（同组材质参数一致）
                group.materials.forEach(m => {
                    if (m.map === item.meta.texture)
                        textureRects.set(m, rect);
                });
            });
        }
        mergedMaterials += group.materials.length;
    }

    // 4. 替换材质并重映射UV。
    // 先在“未改动的几何体”上判定共享冲突：同一几何体若被多个不同材质（或有不参与图集的网格）
    // 使用，必须为参与图集的网格各自克隆一份再重映射；否则原地重映射会污染其他使用者，
    // 而“先映射再克隆”会让克隆体继承已映射的UV，造成二次映射。
    const geometryConsumers = new Map(); // geometry -> Set(material | null)，null 表示该网格不参与图集
    meshMaterials.forEach(({ mesh, material }) => {
        const entry = materialInfos.get(material);
        const willRemap = !(entry && entry.unsafe) && textureRects.has(material);
        let consumers = geometryConsumers.get(mesh.geometry);
        if (!consumers) {
            consumers = new Set();
            geometryConsumers.set(mesh.geometry, consumers);
        }
        consumers.add(willRemap ? material : null);
    });
    const sharedGeometries = new Set();
    geometryConsumers.forEach((consumers, geometry) => {
        if (consumers.size > 1)
            sharedGeometries.add(geometry);
    });

    let remappedMeshes = 0;
    const remappedGeometries = new Set();
    meshMaterials.forEach(({ mesh, material }) => {
        const entry = materialInfos.get(material);
        if (entry && entry.unsafe)
            return;
        const rect = textureRects.get(material);
        if (!rect)
            return;
        mesh.material = rect.material;
        let geometry = mesh.geometry;
        if (sharedGeometries.has(geometry)) {
            geometry = geometry.clone();
            mesh.geometry = geometry;
        }
        // 同一几何体（同一材质）只重映射一次，避免共享几何体被重复映射
        if (!remappedGeometries.has(geometry)) {
            remapGeometryUVs(geometry, rect);
            remappedGeometries.add(geometry);
        }
        remappedMeshes++;
    });

    // 5. 未进入图集的贴图（UV平铺被排除、其他贴图槽位等）也归一化为2的幂，
    //    否则Cesium加载时会将NPOT纹理强制放大到下一2次幂（画质与显存双输）
    const atlasSourceTextures = new Set([...textureRects.keys()].map(material => material.map));
    const normalized = await normalizeTexturePowers(scene, atlasSourceTextures);
    normalizedTextures = normalized.count;

    const skippedMaterials = [...materialInfos.values()].filter(i => i.unsafe).length;
    return {
        mergedMaterials,
        atlasMaterials,
        pages,
        skippedMaterials,
        skippedTextures,
        resizedTextures,
        normalizedTextures,
        remappedMeshes,
    };
};

/**
 * 将场景内所有贴图槽位的非2的幂贴图重采样至最近2的幂（上限2048）。
 * Cesium加载NPOT纹理时会强制放大到下一2次幂，提前重采样画质更好且显存可控。
 * @param {import("three").Scene} scene
 * @param {Map|Set} [excludeTextures] 已进入图集的贴图（无需再处理）
 * @returns {Promise<{count: number}>} 重采样的贴图数量
 */
async function normalizeTexturePowers(scene, excludeTextures) {
    let count = 0;
    const seen = new Set();
    const tasks = [];
    scene.traverse(o => {
        if (!o.isMesh || !defined(o.material))
            return;
        const materials = Array.isArray(o.material) ? o.material : [o.material];
        materials.forEach(material => {
            ['map', 'normalMap', 'emissiveMap', 'aoMap', 'specularMap', 'bumpMap',
                'alphaMap', 'metalnessMap', 'roughnessMap'].forEach(slot => {
                const texture = material[slot];
                if (!defined(texture) || seen.has(texture)
                    || (excludeTextures && excludeTextures.has(texture)))
                    return;
                seen.add(texture);
                tasks.push((async () => {
                    const blob = getMaterialImageBlob(texture);
                    if (!blob)
                        return;
                    const bytes = Buffer.from(await blob.arrayBuffer());
                    const metadata = await getSharp()(bytes).metadata();
                    const width = Math.min(nearestPowerOfTwo(metadata.width), ATLAS_MAX_SIZE);
                    const height = Math.min(nearestPowerOfTwo(metadata.height), ATLAS_MAX_SIZE);
                    if (width === metadata.width && height === metadata.height)
                        return;
                    const resized = await getSharp()(bytes)
                        .resize(width, height, { fit: 'fill', kernel: 'lanczos3' })
                        .png().toBuffer();
                    texture.image = {
                        name: texture.name || '',
                        data: new Blob([resized], { type: 'image/png' }),
                        mimeType: 'image/png',
                    };
                    texture.userData.mimeType = 'image/png';
                    count++;
                })());
            });
        });
    });
    await Promise.all(tasks);
    return { count };
};

// 取材质贴图的图像Blob：兼容两种image形状
// - {name, data: Blob, mimeType}（obj/gltf加载路径的包装形状）
// - Blob本身（FBXLoader直接以Blob作为image）
function getMaterialImageBlob(texture) {
    const image = texture.image;
    if (!defined(image))
        return null;
    if (defined(image.data) && typeof image.data.arrayBuffer === 'function')
        return image.data;
    if (typeof image.arrayBuffer === 'function')
        return image;
    return null;
};

// 贴图是否带非默认 UV 变换（平铺/偏移/旋转）。带变换的贴图无法安全并入图集。
function hasTextureTransform(texture) {
    return texture.offset.x !== 0 || texture.offset.y !== 0
        || texture.repeat.x !== 1 || texture.repeat.y !== 1
        || texture.rotation !== 0
        || texture.center.x !== 0 || texture.center.y !== 0;
};

// 最近的2次幂（≥1）
function nearestPowerOfTwo(n) {
    return Math.max(1, Math.pow(2, Math.round(Math.log2(n))));
};

// 将几何体uv重映射到图集网格单元（向内收缩ATLAS_INSET像素防相邻贴图渗色；flipY材质在单元内翻转v）
function remapGeometryUVs(geometry, rect) {
    const uv = geometry.attributes.uv;
    const { x, y, width, height } = rect.rect;
    const inset = Math.min(ATLAS_INSET, Math.floor(Math.min(width, height) / 4));
    const uScale = (width - inset * 2), vScale = (height - inset * 2);
    const array = uv.array;
    for (let i = 0; i < uv.count; i++) {
        const u = array[i * 2], v = array[i * 2 + 1];
        array[i * 2] = (x + inset + u * uScale) / rect.pageWidth;
        const vv = rect.flipY ? (1 - v) : v;
        array[i * 2 + 1] = (y + inset + vv * vScale) / rect.pageHeight;
    }
    uv.needsUpdate = true;
};

module.exports = { buildTextureAtlas, normalizeTexturePowers, normalizeTextureFormats };
