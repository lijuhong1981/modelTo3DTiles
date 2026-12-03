'use strict';
const draco3d = require("draco3dgltf");
const { parseGlbParts, serializeGlbParts } = require("./glbParts");

// Draco 分量数 → glTF accessor type
const ACCESSOR_TYPE_BY_COMPONENTS = { 1: 'SCALAR', 2: 'VEC2', 3: 'VEC3', 4: 'VEC4' };

/**
 * 修复「Draco-only」GLB。
 *
 * 部分导出器（如 revitToGltf 的 Draco 中间产物）会把几何完全放进
 * KHR_draco_mesh_compression.bufferView，省略标准的 primitive.attributes /
 * primitive.indices / accessors。这种文件不符合 glTF 规范，@gltf-transform
 * 在 preread 时按 primitive.attributes 查 accessor 会直接抛错。
 *
 * 这里通过 Draco 解码器读取每个 bufferView 的元数据（点数/面数/属性类型），
 * 补出没有 bufferView 的 accessor 定义与 primitive 引用；几何仍由
 * @gltf-transform 的 Draco 扩展负责解码，不复制几何数据。
 *
 * @param {Buffer} glbBuffer 原始 GLB
 * @returns {Promise<Buffer|null>} 修复后的 GLB；无需修复时返回 null
 */
async function repairDracoOnlyGlb(glbBuffer) {
    const { json, bin } = parseGlbParts(glbBuffer);
    if (!bin)
        return null;

    // 找出缺少 attributes 或 indices 的 Draco primitive
    const pending = [];
    (json.meshes || []).forEach(mesh => {
        (mesh.primitives || []).forEach(primitive => {
            const draco = primitive.extensions && primitive.extensions.KHR_draco_mesh_compression;
            if (!draco || !draco.attributes)
                return;
            const attributes = primitive.attributes || {};
            const missingAttribute = Object.keys(draco.attributes)
                .some(semantic => attributes[semantic] === undefined);
            if (!missingAttribute && primitive.indices !== undefined)
                return;
            pending.push({ primitive, draco });
        });
    });
    if (pending.length === 0)
        return null;

    // 按 bufferView 分组，并收集需要查询的 Draco 属性 uniqueId
    const groups = new Map();
    pending.forEach(({ draco }) => {
        const bufferView = draco.bufferView;
        let group = groups.get(bufferView);
        if (!group) {
            group = { uniqueIds: new Set() };
            groups.set(bufferView, group);
        }
        Object.values(draco.attributes).forEach(uniqueId => group.uniqueIds.add(uniqueId));
    });

    const decoderModule = await draco3d.createDecoderModule();
    const componentTypeByDracoType = new Map([
        [decoderModule.DT_INT8, 5120],
        [decoderModule.DT_UINT8, 5121],
        [decoderModule.DT_INT16, 5122],
        [decoderModule.DT_UINT16, 5123],
        [decoderModule.DT_UINT32, 5125],
        [decoderModule.DT_FLOAT32, 5126],
    ]);
    const decoded = new Map();
    for (const [bufferView, group] of groups) {
        decoded.set(bufferView, decodeDracoMetadata(
            decoderModule, componentTypeByDracoType, json, bin, bufferView, group.uniqueIds));
    }

    const accessors = json.accessors || (json.accessors = []);
    const attributeAccessors = new Map(); // `${bufferView}:${semantic}:${uniqueId}` -> accessor index
    const indexAccessors = new Map();     // bufferView -> accessor index

    pending.forEach(({ primitive, draco }) => {
        const info = decoded.get(draco.bufferView);
        primitive.attributes = primitive.attributes || {};
        for (const semantic in draco.attributes) {
            if (primitive.attributes[semantic] !== undefined)
                continue;
            const uniqueId = draco.attributes[semantic];
            const key = draco.bufferView + ':' + semantic + ':' + uniqueId;
            let accessorIndex = attributeAccessors.get(key);
            if (accessorIndex === undefined) {
                const meta = info.attributeMeta.get(uniqueId);
                if (!meta)
                    throw new Error('Draco 属性 ' + semantic + ' (uniqueId=' + uniqueId + ') 未在 bufferView ' + draco.bufferView + ' 中找到');
                const accessorDef = {
                    componentType: meta.componentType,
                    count: info.numPoints,
                    type: meta.type,
                };
                // 整数颜色/权重按 normalized 处理，与 glTF 约定一致
                if ((semantic === 'COLOR_0' || semantic === 'WEIGHTS_0') && meta.componentType !== 5126)
                    accessorDef.normalized = true;
                accessorIndex = accessors.push(accessorDef) - 1;
                attributeAccessors.set(key, accessorIndex);
            }
            primitive.attributes[semantic] = accessorIndex;
        }
        if (primitive.indices === undefined && info.numFaces > 0) {
            let accessorIndex = indexAccessors.get(draco.bufferView);
            if (accessorIndex === undefined) {
                // 与 @gltf-transform 的 decodeIndex 阈值保持一致
                accessorIndex = accessors.push({
                    componentType: info.numPoints <= 65534 ? 5123 : 5125,
                    count: info.numFaces * 3,
                    type: 'SCALAR',
                }) - 1;
                indexAccessors.set(draco.bufferView, accessorIndex);
            }
            primitive.indices = accessorIndex;
        }
    });

    return serializeGlbParts({ json, bin });
}

/**
 * 解码一个 Draco bufferView 的元数据。
 * @returns {{numPoints:number, numFaces:number, attributeMeta:Map<number,{componentType:number,type:string}>}}
 */
function decodeDracoMetadata(decoderModule, componentTypeByDracoType, json, bin, bufferViewIndex, uniqueIds) {
    const view = (json.bufferViews || [])[bufferViewIndex];
    if (!view)
        throw new Error('Draco bufferView 不存在: ' + bufferViewIndex);
    if (view.buffer !== 0)
        throw new Error('Draco-only GLB 仅支持单 buffer，bufferView ' + bufferViewIndex + ' 指向 buffer ' + view.buffer);
    const start = bin.byteOffset + (view.byteOffset || 0);
    const bytes = new Int8Array(bin.buffer, start, view.byteLength);
    const decoder = new decoderModule.Decoder();
    const buffer = new decoderModule.DecoderBuffer();
    let mesh = null;
    try {
        buffer.Init(bytes, bytes.length);
        const geometryType = decoder.GetEncodedGeometryType(buffer);
        if (geometryType !== decoderModule.TRIANGULAR_MESH)
            throw new Error('Draco-only GLB 含非三角网格几何(geometryType=' + geometryType + ')，暂不支持');
        mesh = new decoderModule.Mesh();
        const status = decoder.DecodeBufferToMesh(buffer, mesh);
        if (!status.ok())
            throw new Error('Draco 解码失败(bufferView ' + bufferViewIndex + '): ' + status.error_msg());
        const attributeMeta = new Map();
        uniqueIds.forEach(uniqueId => {
            const attribute = decoder.GetAttributeByUniqueId(mesh, uniqueId);
            if (!attribute || attribute.ptr === 0)
                throw new Error('Draco 属性不存在(uniqueId=' + uniqueId + ', bufferView=' + bufferViewIndex + ')');
            const componentType = componentTypeByDracoType.get(attribute.data_type());
            const type = ACCESSOR_TYPE_BY_COMPONENTS[attribute.num_components()];
            if (!componentType)
                throw new Error('不支持的 Draco 数据类型: ' + attribute.data_type());
            if (!type)
                throw new Error('不支持的 Draco 分量数: ' + attribute.num_components());
            attributeMeta.set(uniqueId, { componentType, type });
        });
        return { numPoints: mesh.num_points(), numFaces: mesh.num_faces(), attributeMeta };
    } finally {
        if (mesh)
            decoderModule.destroy(mesh);
        decoderModule.destroy(buffer);
        decoderModule.destroy(decoder);
    }
}

module.exports = { repairDracoOnlyGlb };
