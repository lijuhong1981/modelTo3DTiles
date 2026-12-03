# modelTo3DTiles

[![npm version](https://img.shields.io/npm/v/@lijuhong1981%2Fmodelto3dtiles)](https://www.npmjs.com/package/@lijuhong1981/modelto3dtiles)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

将普通精细模型转换为 [3D Tiles](https://github.com/CesiumGS/3d-tiles) 的命令行工具,可在 [Cesium](https://cesium.com/platform/cesiumjs/) 或 [threejs](https://threejs.org/) 中加载,支持 `.obj`、`.fbx`、`.gltf`、`.glb` 格式。

## 特性

- **多格式输入**:obj(含 mtl/贴图)、fbx(自动读取文件声明的 UpAxis)、gltf/glb(含 Draco 压缩输入与 glTF 1.0 自动升级 2.0)
- **贴图格式/朝向归一化**:fbx 的 v-up 贴图自动转换为 glTF 约定,避免加载端上下翻转;内嵌 TIFF/BMP/WebP 等 glTF 不支持的贴图自动转 PNG
- **坐标自动归一化**:向上轴自动转换为 glTF 规范的 Y-up,锚点自动修正至模型包围盒中心,支持经纬度定位与自动贴地
- **空间切分**:瓦片按空间递归切分聚集,视锥剔除按瓦片生效
- **纹理图集**:可合并材质的贴图合成 2 的幂图集页并重映射 UV,显著减少 draw call
- **贴图外置去重**:瓦片间共享贴图文件(按内容哈希),避免重复下载与显存占用
- **Draco 几何压缩**:瓦片几何体积压缩约 90%,加载端由 Cesium 自动解码;单瓦片超过 100 万三角面时自动跳过压缩,不影响其余瓦片
- **未使用元素清理**:输出瓦片自动剔除未引用的材质/节点/网格/accessor 等冗余元素(基于 gltf-pipeline,无论是否启用 Draco 均生效)
- **实例化保留**:glTF 输入中共享几何的实例构件(如族实例)以 `EXT_mesh_gpu_instancing` + `EXT_instance_features` 输出,只存一份几何 + 每实例矩阵表,体积与转换内存大幅下降,逐构件拾取/显隐/BIM属性查询不受影响(需 CesiumJS ≥ 1.107)
- **BIM 语义属性**:配合 [revitTo3DTiles](https://github.com/lijuhong1981/revitTo3DTiles) 插件（revitToGltf 的继任者，旧仓库已废弃）导出的 `.metadata` sidecar(`--md`),构件的名称/元素ID/类别/族/类型/楼层/参数集写入 `EXT_structural_metadata` 多列属性表,支持按构件查询与按楼层/类别过滤
- **构件级拾取**:输出附带 `EXT_mesh_features` / `EXT_structural_metadata` 扩展,Cesium 中可按构件(如单个座椅)拾取、查询、显隐、着色;同一构件的多个图元归并为单一 featureId
- **b3dm / glb 双格式**:默认 b3dm(3D Tiles 经典格式),可切换 glb 瓦片(3D Tiles 1.1)

## 安装

**npm 安装**(需 Node.js ≥ 18):

```bash
# 全局安装后使用 modelTo3DTiles 命令
npm install -g @lijuhong1981/modelto3dtiles

# 或免安装直接运行
npx @lijuhong1981/modelto3dtiles -i ./model.obj
```

**exe 免安装**(Windows):从 [Releases](../../releases) 下载 `modelTo3DTiles.exe`。

**从源码运行**:

```bash
git clone https://github.com/lijuhong1981/modelTo3DTiles.git
cd modelTo3DTiles
npm install
npm run build:esbuild
```

## 使用

npm 全局安装或 exe 方式下,直接使用 `modelTo3DTiles` 命令:

```bash
# 基本转换(obj/fbx/gltf/glb 均可),默认已启用纹理图集与Draco压缩
modelTo3DTiles -i ./model.obj

# BIM模型:连同revitTo3DTiles导出的.metadata一起转换,构件属性随瓦片写入属性表
modelTo3DTiles -i ./station.glb --md ./station.metadata

# 指定输出目录与经纬度(默认 116.4074,39.9042)
modelTo3DTiles -i ./model.fbx -o ./output --lla 106.55,29.56,0

# 追求最高画质、加载端零解码开销:关闭Draco压缩与纹理图集
modelTo3DTiles -i ./model.gltf -o ./output --no-draco --no-ta
```

从源码运行时,将命令换为 `node main.js`,参数完全相同:

```bash
node main.js -i ./model.obj
```

输入模型向上坐标轴自动识别与转换:obj 默认按 Z-up 处理(可用 `--inputUpAxis` 指定),fbx 读取文件 GlobalSettings 声明的 UpAxis,gltf/glb 按规范固定 Y-up。glTF 1.0 输入自动升级至 2.0 后转换(旧扩展材质同时转为 PBR),无需额外参数。

## 大模型与内存

转换在进程内完成几何合并与瓦片烘焙,内存占用随源模型三角形数增长。直接运行 `node main.js` 时 V8 堆上限约 4GB(启动日志会打印实际值),GB 级 FBX 可能报 `JavaScript heap out of memory`,需要按模型规模提高堆上限:

```bash
# 1GB 级 FBX 建议至少 12GB 堆(实测约 1.2GB 的 FBX 需 12GB,转换约 3 分钟)
node --max-old-space-size=12288 main.js -i ./large.fbx -o ./output
```

exe 版本启动时已预设 24GB 堆,处理超大模型无需额外参数。material 模式合并几何时会统一转非索引,叶层顶点数可能显著大于源模型顶点数(例如 4000 万三角面模型可达 1.2 亿叶层顶点),请预留足够内存与磁盘空间。

## 命令参数

|参数名称|别名|描述|类型|默认值|是否必须|
|:---:|:---:|:---:|:---:|:---:|:---:|
|--help|-h|显示帮助|Boolean||否|
|--version|-v|显示版本号|Boolean||否|
|--input|-i|输入模型路径|String||是|
|--output|-o|模型输出目录,<br>不填则在模型文件目录下自动创建一个3dtiles目录。|String||否|
|--metadata|--md|输入BIM语义sidecar(.metadata),<br>将构件的BIM属性(名称/元素ID/<br>类别/族/类型/楼层/参数集)写入瓦片内<br>EXT_structural_metadata多列属性表,<br>支持加载端按构件查询与<br>按楼层/类别过滤。<br>.metadata由revitTo3DTiles插件导出<br>(旧revitToGltf仓库已废弃),<br>其Elements数组的Key字段与<br>glTF节点extras.uniqueId一一对应。|String||否|
|--inputUpAxis|--iua|设置输入模型的向上坐标轴,<br>[可选值:X,Y,Z,-X,-Y,-Z]<br>obj默认按Z-up处理并自动转换,<br>fbx默认读取文件GlobalSettings声明的UpAxis,<br>gltf/glb按规范固定为Y-up。|String|见描述|否|
|--rotation|-r|手动设置模型旋转角度,<br>格式为[x,y,z],单位为度。<br>坐标轴朝向已自动归一化,<br>仅当模型存在轴向以外的偏转<br>(如偏离正北)时才需要设置。|String||否|
|--lngLatAlt|--lla|设置模型经度、纬度、海拔高度,<br>格式为[longitude,latitude,altitude],<br>高度单位为米。|String|116.4074,<br>39.9042,0|否|
|--correctCenter|--cc|自动修正模型锚点至模型<br>包围盒中心点,<br>修正后经纬度对应包围盒中心。|Boolean|true|否|
|--b3dm||以b3dm容器输出瓦片,<br>3D Tiles经典格式,兼容传统前端;<br>关闭则输出glTF瓦片(3D Tiles 1.1)。|Boolean|true|否|
|--split|-s|设置瓦片拆分方式,<br>[可选值:spatial,material]<br>material按材质顺序装填<br>(默认,适合单精度精细模型,<br>draw call恒为材质数、<br>体积最小、加载最快);<br>spatial按空间递归切分并生成<br>LOD层级瓦片,远景渲染粗层、<br>近景refine细层,<br>适合大体量场景的漫游剔除,<br>体积约为material的4倍,<br>同精度模型下收益有限。<br>|String|material|否|
|--textureAtlas|--ta|启用纹理图集优化:<br>将可合并材质的贴图按尺寸分桶<br>合成2的幂网格图集页并重映射UV,<br>减少材质数与draw call;<br>非2的幂贴图重采样至最近2的幂。<br>仅baseColor贴图、UV在[0,1]内的<br>材质参与合并。|Boolean|true|否|
|--resampleTextures|-rst|将非2的幂贴图重采样至<br>最近2的幂(含全部贴图槽位),<br>避免Cesium将NPOT纹理放大到<br>下一2次幂导致显存膨胀;<br>启用textureAtlas时无需单独开启。|Boolean|true|否|
|--draco|-d|启用Draco几何压缩<br>(KHR_draco_mesh_compression),<br>瓦片体积大幅下降,<br>加载端由Cesium自动解码;<br>含featureId属性,<br>与构件拾取兼容。|Boolean|true|否|
|--mergePrimitive|-mp|设置是否合并材质相同的网格图元。|Boolean|true|否|
|--instancing||保留glTF输入的实例化网格<br>(EXT_mesh_gpu_instancing+<br>EXT_instance_features):<br>同几何多构件(如族实例)只存<br>一份几何+每实例矩阵表,<br>体积与转换内存大幅下降,<br>构件拾取/显隐/BIM属性查询<br>不受影响(--md属性表随<br>实例瓦片一并写入);<br>仅material拆分模式生效,<br>spatial自动回退为展开。<br>需Cesium 1.107+加载。|Boolean|true|否|
|--tileSize|-ts|设置期望的单个瓦片存储容量,<br>单位mb。|Number|10|否|
|--clampToGround|--ctg|设置模型是否自动贴地,<br>为true时altitude属性失效。|Boolean|true|否|
|--noneTransform|--nt|是否不设置模型变换矩阵,<br>为true时lngLatAlt、clampToGround等<br>属性失效。|Boolean|false|否|

另有面向 obj 材质转换的高级参数(透传自 obj2gltf,一般无需设置):`--checkTransparency`、`--packOcclusion`、`--metallicRoughness`、`--specularGlossiness`、`--unlit`,详见 `modelTo3DTiles -h`。

## 调参建议

瓦片策略(`--split`)的选择取决于**模型精度结构与浏览方式**:

| 场景 | 推荐配置 | 原因 |
|---|---|---|
| 单精度精细模型(默认情况) | `-s material`(默认) | draw call 恒为材质数(理论下限),体积最小、加载最快、行为可预期 |
| 大体量场景 + 漫游剔除 | `-s spatial` | 生成LOD层级瓦片:远景渲染粗层(根瓦片图元数等于材质切分下限),镜头推进逐分支refine近景细层 |

说明:当前粗层与细层为**同一精度的几何**(仅聚合粒度不同),spatial 模式体积约为 material 的 4 倍,近景 draw call 略高于 material——它的完整收益依赖多精度简化(粗层真减三角形),适合确认需要漫游剔除的大场景再启用;配合 `--ts 2~4` 调细叶子粒度可增强剔除敏感性。

### Draco 压缩与容错

- 单个瓦片三角形数超过 100 万时跳过压缩(Draco 编码器在超大单图元上可能内存耗尽),该瓦片保持未压缩,其余瓦片照常压缩。
- 某瓦片压缩失败时只用「仅清理」模式回退该瓦片为未压缩;仅当失败确认为 WASM 内存耗尽时才关闭后续瓦片的压缩,数据类错误不会影响其余瓦片。
- FBX 内嵌的 TIFF/BMP/WebP 等非 glTF 贴图会在转换前自动转为 PNG,避免 gltf-pipeline 读取图片头失败并波及 Draco。

## 输出结构

```
output/
├── tileset.json      # 3D Tiles 入口
├── Tile-0.b3dm       # 瓦片内容(b3dm或glb)
├── Tile-1.b3dm
└── textures/         # 外置共享贴图与图集页
```

**注意**:`textures/` 目录与瓦片文件必须整体分发,不可只拷贝 `.b3dm` 文件。

## Cesium 加载

```js
const tileset = await Cesium.Cesium3DTileset.fromUrl('output/tileset.json');
viewer.scene.primitives.add(tileset);
viewer.zoomTo(tileset);

// 构件级拾取:点击查询构件名称、单独显隐/着色
const handler = new Cesium.ScreenSpaceEventHandler(viewer.canvas);
handler.setInputAction(movement => {
    const feature = viewer.scene.pick(movement.position);
    if (feature instanceof Cesium.Cesium3DTileFeature) {
        console.log(feature.getProperty('name'));  // 构件名称
        feature.color = Cesium.Color.RED;          // 单构件高亮
    }
}, Cesium.ScreenSpaceEventType.LEFT_CLICK);
```

版本要求:CesiumJS ≥ 1.104(`Cesium3DTileset.fromUrl` API);构件级拾取(EXT_mesh_features)需 ≥ 1.97,实例化输出(EXT_mesh_gpu_instancing/EXT_instance_features)需 ≥ 1.107(实测 1.137 可用),建议直接使用最新版。

## 在 threejs 中使用

两种方式,按场景选择。

**方式一:直接加载瓦片 GLB**(简单场景,自行管理相机与剔除)

转换时用 `--no-b3dm` 输出 glTF 瓦片,遍历 `tileset.json` 逐个加载合成。输出为模型局部坐标系(米,Y-up),不含地理定位,需自行摆放:

```js
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';

// 默认开启的Draco压缩需要配置解码器
const dracoLoader = new DRACOLoader();
dracoLoader.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/');
const loader = new GLTFLoader();
loader.setDRACOLoader(dracoLoader);

const group = new THREE.Group();
const tileset = await (await fetch('output/tileset.json')).json();
for (const child of tileset.root.children) {
    const gltf = await loader.loadAsync('output/' + child.content.uri);
    group.add(gltf.scene);
}
scene.add(group);
```

**方式二:经 [3d-tiles-renderer](https://github.com/NASA-AMMOS/3d-tiles-renderer) 加载完整 tileset**(需要瓦片调度、视锥剔除时)

```js
import { TilesRenderer } from '3d-tiles-renderer';

const tiles = new TilesRenderer('output/tileset.json');
tiles.setCamera(camera);
tiles.setResolutionFromRenderer(renderer);
scene.add(tiles.group);

// 渲染循环中更新
tiles.update();
```

说明:

- 启用 `--draco` 时务必配置 `DRACOLoader`(b3dm 容器需自行剥离 28 字节头再交由 GLTFLoader,建议直接用 `--no-b3dm`);
- `textures/` 目录需与瓦片同目录部署(外置贴图按相对路径解析);
- **构件拾取**:GLTFLoader 不识别 `EXT_mesh_features`/`EXT_instance_features` 扩展,但 `_FEATURE_ID_0` 属性会保留在几何体上——实例化构件(`EXT_mesh_gpu_instancing`)被渲染为 `InstancedMesh`,拾取用 `intersection.instanceId` 读实例属性 `geometry.getAttribute('_FEATURE_ID_0')`(loader 原样保留实例语义大小写);合并网格为逐顶点属性,但 loader 会把自定义顶点语义**小写化**为 `_feature_id_0`,拾取用 `intersection.face.a` 顶点索引。构件名称/属性可自行解码 GLB JSON 块中 `EXT_structural_metadata` 的属性表(stringOffsets 均为 BIN 块内偏移)。

## 从源码构建 exe

```bash
npm install
npm run build        # esbuild打包 + pkg封装为 node22-win-x64 可执行文件
```

产物约 210MB(内嵌 Node 运行时、Cesium 资源与 Draco/图像原生库),首次构建需从网络下载 Node 运行时。

## 更新记录

### 2.2.2

- 修复旋转（`-r`）时实例化组包围盒被放大：此前对聚合 AABB 整体 `applyMatrix4`，长轴方向实例组旋转后会被撑成“盒子的包围盒”（本站实测根节点南北向 49m → 312m）；改为按实例逐个变换局部包围盒再求并集
- 包围盒偏大只影响剔除/SSE 与加载距离，不影响渲染几何；修正后 `tileset.geometricError` 也随之收敛
- 兼容「Draco-only」GLB（几何只存在于 `KHR_draco_mesh_compression`，缺少 `primitive.attributes/indices/accessors`，如 revitToGltf 的 Draco 中间产物）：读取失败时自动补全 accessor 定义后重试

### 2.2.1

- 修复 FBX 贴图上下翻转:加载阶段统一 UV/`flipY` 到 glTF 约定
- 修复纹理图集对 OBJ 贴图的 V 轴二次翻转,以及共享几何/复用贴图导致的重映射与错配
- 修复 glTF 多 scene 输入、无材质 primitive、属性集合不一致合并在内的多处崩溃
- 修复不同 primitive 复用同一 accessor 时 UV 被重复重映射的问题
- 修复实例化节点内部 `userData` 泄漏到 glTF `extras`,避免实例矩阵重复存储
- 修复实例 featureId 超过 65535 时的静默回绕,改为按需使用 `UNSIGNED_INT`
- 新增非 glTF 贴图格式(TIFF/BMP/WebP 等)自动转 PNG;Draco 失败只回退当前瓦片
- 修正 `tileset.json` 的 `asset.generator` 字段、GLB BIN 块对齐与图集按材质登记的若干细节

## License

[MIT](./LICENSE)
