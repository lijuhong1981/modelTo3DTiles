const path = require('path');
const fs = require('fs');
const { Document, NodeIO } = require('@gltf-transform/core');
const { ALL_EXTENSIONS } = require('@gltf-transform/extensions');
const draco3d = require('draco3dgltf');
const gltfPipeline = require('gltf-pipeline');
const { repairDracoOnlyGlb } = require('./dracoOnlyGlb');

module.exports = loadGLTF;

/**
 * 加载GLTF文件
 * @param {string} inputPath - GLTF文件路径
 * @param {object} options - 选项参数
 * @returns {Promise<Document>} GLTF文档
 */
async function loadGLTF(inputPath, options) {
    console.time('loadGLTFTime');

    // Configure I/O.
    const io = new NodeIO()
        .registerExtensions(ALL_EXTENSIONS)
        .registerDependencies({
            'draco3d.decoder': await draco3d.createDecoderModule(), // Optional.
            'draco3d.encoder': await draco3d.createEncoderModule(), // Optional.
        });

    //gltf-transform仅支持glTF 2.0(1.0资产直接抛Unsupported glTF version);
    //检测到1.0输入时先用gltf-pipeline升级(updateVersion阶段同时将旧扩展材质
    //如KHR_materials_common转为PBR),升级后buffer/贴图内嵌为data URI,
    //readJSON/readBinary无需再访问外部资源文件
    const upgraded = await upgradeToGltf2(inputPath);
    let document;
    try {
        document = upgraded !== null
            ? (upgraded.json !== undefined
                ? await io.readJSON({ json: upgraded.json, resources: {} })
                : await io.readBinary(new Uint8Array(upgraded.glb)))
            : await io.read(inputPath);
    } catch (err) {
        // 兼容「Draco-only」GLB：部分导出器（如 revitToGltf 的 Draco 中间产物）把几何完全放进
        // KHR_draco_mesh_compression，省略 primitive.attributes/indices/accessors，导致
        // @gltf-transform 在 preread 查 accessor 时抛错。补全 accessor 定义后重试。
        const repairBuffer = getRepairBuffer(inputPath, upgraded);
        if (!repairBuffer)
            throw err;
        const repaired = await repairDracoOnlyGlb(repairBuffer);
        if (!repaired)
            throw err;
        console.warn('检测到 Draco-only GLB(primitive 缺少 attributes/accessors)，已补全 accessor 后重试: ' + inputPath);
        document = await io.readBinary(new Uint8Array(repaired));
    }
    console.timeEnd('loadGLTFTime');
    return document;
};

/**
 * 读取用于 Draco-only 修复的 GLB 数据。
 * @param {string} inputPath
 * @param {{glb?: Uint8Array, json?: object}|null} upgraded
 * @returns {Buffer|null}
 */
function getRepairBuffer(inputPath, upgraded) {
    if (path.extname(inputPath).toLowerCase() !== '.glb')
        return null;
    if (upgraded && upgraded.glb)
        return Buffer.from(upgraded.glb);
    return fs.readFileSync(inputPath);
};

/**
 * 检测glTF 1.0输入并升级为2.0。
 * @param {string} inputPath - GLTF/GLB文件路径
 * @returns {Promise(object|null)} 1.0时返回{json}或{glb}(升级产物),2.0返回null
 */
async function upgradeToGltf2(inputPath) {
    const ext = path.extname(inputPath).toLowerCase();
    const resourceDirectory = path.dirname(inputPath);
    if (ext === '.glb') {
        //只读12字节头部探测容器版本,避免GB级GLB全量读入两次(探测+io.read)
        const fd = fs.openSync(inputPath, 'r');
        const header = Buffer.alloc(12);
        fs.readSync(fd, header, 0, 12, 0);
        fs.closeSync(fd);
        //GLB v1(含KHR_binary_glTF)由gltf-pipeline的parseGlb解析
        if (header.toString('ascii', 0, 4) !== 'glTF' || header.readUInt32LE(4) !== 1) return null;
        console.log('检测到glTF 1.0输入(GLB v1),使用gltf-pipeline升级至2.0: ' + inputPath);
        const results = await gltfPipeline.processGlb(fs.readFileSync(inputPath), { resourceDirectory });
        return { glb: results.glb };
    }
    const json = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
    //1.0旧文件可能只在根级version声明(gltf-pipeline的updateVersion同样优先读它)
    const version = parseFloat(json.version ?? (json.asset && json.asset.version));
    if (isNaN(version) || version >= 2) return null;
    console.log('检测到glTF 1.0输入,使用gltf-pipeline升级至2.0: ' + inputPath);
    const results = await gltfPipeline.processGltf(json, { resourceDirectory });
    return { json: results.gltf };
}
