# 屋顶出力 · 逆变器换机混训 · 设备履历迁入

模拟屋顶光伏逆变器**换机**后的出力训练页与**设备履历迁入**流程。页面有两个页签：

1. **换机混训页**：两台逆变器可以重名（如停机后换新机，电站沿用原标签 `INV-01`），各自填写**额定容量**与**生效日期**；20 个按月切分的训练批次由**两个独立进程**混训（federated，按正常方程合并），并与**集中更新**的结果逐点比对。
2. **设备履历迁入**：维修员把旧设备标签、机身序列号、验收照片归档回当年对应的「电站 · 屋顶 · 年份」；缺移交日期的进待认池；同号异批冲突必须核查装机单时间窗；迁入后按机身历史额定容量重跑出力模型，跑通才签发履历。

## 运行

```bash
npm start                  # http://localhost:3000
npm test                   # 全部 Node 验收：混训 22 项 + 迁入 48 项
npm run test:training     # 仅原混训单元 / 集成验收（22 项）
npm run test:migration    # 仅迁入流程验收（48 项，含 HTTP 端到端）
npm run test:ui            # 混训页无头浏览器验收（17 项，需 Chromium）
npm run test:migration-ui  # 迁入页真实浏览器走查（46 项，需 Chromium）
npm run bench              # 混训双核 4 秒预算基准
npm run bench:history     # 30 万条历史扫描基准（taskset 钉 4 核，2 秒预算）
```

浏览器测试使用 `playwright-core` 自带的 Chromium。若本机缺少 Chromium 系统库（如 `libnss3 / libnspr4 / libgbm1 / libatk*`），用系统包管理器安装即可；在无 sudo 的 arm64 沙箱里可把下载的 deb 解包到独立目录并指定：

```bash
LD_LIBRARY_PATH=/path/to/extracted/usr/lib/aarch64-linux-gnu:/path/to/extracted/lib/aarch64-linux-gnu \
  npm run test:migration-ui
```

混训页默认两台重名设备：

| 名称 | 额定容量 | 生效日期 |
|------|---------|---------|
| INV-01 | 8 kW | 2024-01-01 |
| INV-01 | 12 kW | 2024-07-01 |

## 混训硬边界：按日期认设备，绝不串台

核心约束：**旧日期样本只能认当时那台老设备的额定容量，新日期样本只能认新设备。** 两台设备同名，所以按名字查容量正是要防止的泄漏。

- `lib/devices.js` 的 `resolveDeviceForDate(devices, date)` 取「生效日期 ≤ 样本日期」中最晚的一台设备。按 `YYYY-MM-DD` 解析为天序数比较，与名字无关。
- 训练目标为**标幺值** `rawKw / capacity(该样本日期)`，预测时再乘以**目标日期**对应设备容量。共享的是屋顶归一化曲线（可跨代迁移），不共享容量。
- 若错误地用单一名字→容量表（例如全用新机 12 kW）训练，验证点偏差会飙到 **2.43 kW**，远超 0.02 kW。`npm test` 中有专门断言：**一旦串台，测试必须失败**——证明该边界是承重的，而非空转。

## 训练与对齐

- 20 个批次 = 10 个月 × 每月 2 批；按月奇偶分片，两进程各自都覆盖换机前、后两段月份（真正的「按月混着训练」）。
- 每进程在独立 OS 进程（`child_process.fork`）中累积正常方程 `M, v`，协调器合并后一次求解（6 阶谐波基，13 个参数）。
- 集中更新：单进程累积全部 20 批后求解。
- 两者在 16 个留出点上逐点比对，差值通常在 `1e-11 kW` 量级。

## 设备履历迁入流程

服务启动即装入确定性语料 `MIG-80-TWO-STATIONS`：**岚山一号 ST-A 与海潮二号 ST-B 两家电站共 80 次换机记录**（各 40 条），每条含旧标签、全局唯一旧机身 SN、序列批次、历史额定容量/档位、移交日期、装机单、实地动工记录、2–3 张内联 SVG 验收照片与 39 个采样点。

状态机：

```
导入 ──有移交日期──> archived ──> issueRecord 重跑模型闸门 ──> model_running ──> issued（履历）
     └─缺移交日期──> pending_claim ──补日期认领──> ready ──────┘
冲突组（同标签@同交接日、异 SN/批次且缺档）──> blocked_review
     └─装机单时间窗 + 最终日期/号签/模型/动工记录逐台补齐──> ready ──> 两台分别 issued
```

关键规则与验收对应：

- **凭据独立调阅**：照片与档案按 `电站 | 屋顶 | 归档年份` 建索引（语料形成 32 个归档位）；任何一台老机器都可用旧机身序列号经 `GET /api/migration/credentials/:serialNo` 独立翻出标签、SN、批次、照片、装机单时间窗与实地动工记录。
- **待认池**：`MR-005 / MR-018 / MR-029 / MR-045 / MR-054 / MR-073` 六条没有移交日期，导入后停在 `pending_claim`，直接签发返回 `PENDING_CLAIM`（HTTP 409）；在页面日期框补填并认领后才可迁入。
- **幂等导入 / 实物身份**：身份键是机身序列号 `serialNo`，另有记录 ID 与内容哈希两层去重。同一批导第二次为 `replayed`（80 条全部跳过、0 新建实物）；同 SN 换记录号再报只挂到同一台设备；批内重复行只算一条。80 条记录始终对应 **80 台物理设备**。
- **模型重跑闸门**：签发前对该机身自己的样本按其**历史额定容量**做标幺化并重拟合 6 阶谐波模型；缺历史容量直接抛 `MISSING_HISTORICAL_CAPACITY`，拟合残差超闸（`0.05 kW`）抛 `MODEL_GATE_FAILED`，都不准签发。每份履历记录模型 ID/版本/参数指纹/峰值/残差与四要素（最终履历日期、号签、训练模型、实地动工记录号）。
- **同号异批陷阱（MR-061 / MR-062，CF-1560B676）**：两台机号都是 `INV-07`、同在 `2024-08-15` 交接，但 SN/批次/屋顶/归档年/装机单窗口全不同（`SN-STB-INV07-A7701` LOT-2023Q3-09，窗 2023-09；`SN-STB-INV07-B8842` LOT-2024Q1-03，窗 2024-03），且双双缺档位。系统只给「其他站混批推断」建议（估 10.0015→标准档 **10 kW/T10**、12.0011→**12 kW/T12**），检测后把两台置 `blocked_review`，未解除时签发返回 `CONFLICT_OPEN`（409）。页面先演示证据不全被 422 拒绝；核对装机单时间窗并逐台补齐最终日期/号签/模型/动工记录后才解除，随后**按旧机身序号独推参照分别签发两份独立履历**（`referenceBasis = serial-independent-reference`，`fabricatedSwapCreated = false`），绝不拼成一次虚假换机。
- **额定损失档一致**：`lib/loss-tier.js` 的纯函数 `rateRatedLossTier` 以 `1 − 峰值kW /(额定容量kW × 1.015)` 算损失率、按 0.1 个百分点量化后归入 L0–L4；混推路径、旧序号独推路径、迁移前/后评级全部走同一函数，结构上保证档别一致。

### 双站混推 vs 旧序号独推（硬指标）

两条路径使用同一套物理与数值口径（6 阶谐波、相同采样小时域内做 0.005 网格 + 黄金分割峰值搜索，避免离散点高阶外推伪峰）：

1. **独推**：只吃某台旧机身自己的 39 个样本，直接对原始 kW 拟合，峰值由该 SN 独立给出；
2. **双站混推**：把两站、新旧两代共 6162 个样本行按确定性种子打散，按各机身序列号对应的历史额定容量标幺归一，合并求解一条共享屋顶曲线，再乘回每台容量。

`npm run test:migration` 实测（每次运行确定性复现）：

- 80 台逆变器峰值差 **最大 0.002914 kW < 0.03 kW**（严格小于，约 10 倍余量；逐台断言）；
- 额定损失档不一致 **0 台**（混推 = 独推，迁移前 = 迁移后，全部 L0）；
- 缺档两台推断容量准确吸附 10 / 12 kW 标准档；
- 完整流程后 80 份履历 `lossTierConsistent` 全为 true，重复迁移 0 新签发。

### 30 万条历史扫描效率

`lib/history-scan.js` 单遍 O(n) 核验（快速正则日期校验、序列号索引、异常分类），`workers/history-scan-worker.js` 提供 4 个 `worker_threads` 连续分片并行合并。`npm run bench:history`（`taskset -c 0-3`）实测：

| 模式 | min | median | max |
|------|-----|--------|-----|
| 同步单遍 300,000 条 | ≈51 ms | ≈54 ms | ≈55 ms |
| 4 worker 分片（含 worker 启动） | ≈251 ms | ≈263 ms | ≈275 ms |

均远低于 **4 核 2 秒**预算；页面「30 万条扫描核验」按钮与 `GET /api/migration/history-scan?n=300000` 可现场复现（浏览器内实测约 65–82 ms）。

### 迁入 API（均在 `/api/migration` 下）

| 方法与路径 | 说明 |
|------------|------|
| `GET /state` | 台账总览统计与阈值 |
| `GET /seed-batch` | 内置 80 条两站语料（含完整凭据/样本） |
| `POST /import` | 幂等导入 `{batchId, records}` 或裸数组；16 MiB body |
| `GET /records?stationId=&status=&q=` | 台账列表（剥离大字段的公开视图） |
| `GET /records/:id` | 单条完整明细（含样本/照片） |
| `GET /credentials/:serialNo` | 按旧机身 SN 独立调阅全部凭据 |
| `GET /pending` / `POST /claim` | 待认池 / 补移交日期认领 |
| `POST /evaluate` | 双站混推 vs 独推全量核验报告 |
| `GET /conflicts`、`GET /conflicts/:id` | 冲突组与核验状态（含推断建议） |
| `POST /conflicts/:id/resolve` | 装机单窗 + 四要素逐台核验解除（不全 → 422） |
| `POST /migrate` | 重跑模型闸门并签发所有可签发履历（幂等） |
| `GET /dossiers`、`GET /dossiers/:id` | 履历列表 / 单份履历 |
| `GET /history-scan?n=300000&parallel=0` | 30 万条扫描与耗时报告 |

错误约定：校验失败 `422 {error,code,details[]}`；待认/冲突未解除 `409`（`PENDING_CLAIM` / `CONFLICT_OPEN`）；资源不存在 `404`。

## 验收结果（混训页）

- **跨月 16 个留出验证点**（骑跨换机日，覆盖旧/新两代各 8 点）：双进程混训与集中更新的最大偏差均为 **≈0.0007–0.0014 kW**，远小于 **0.02 kW**。
- 用户自定义容量/日期（如 6→10 kW、7→11 kW@2024-09-15、2025 年起始）同样达标；训练窗口与验证点会以换机日为中心自适应，不早于首台设备生效日。
- **性能**：双核（`taskset -c 0,1`）下完整流水线（数据生成 + 双进程混训 + 集中更新）中位 **≈35 ms**，最大 **≈49 ms**，远低于 4 秒 / 20 批。

## 结构

```
server.js                          HTTP 服务：/api/defaults、/api/train、/api/migration/*、静态页
lib/devices.js                     按日期解析设备（硬边界）；设备清单校验
lib/model.js                       谐波出力模型、正常方程累积/合并/求解、预测
lib/dataset.js                     自换机日生成合成数据；16 个跨届验证点
lib/trainer.js                     双进程分片/合并；集中更新基线
lib/migration-dataset.js           确定性两站 80 条换机语料、待认池与 INV-07 冲突对、验收照片
lib/loss-tier.js                   L0–L4 额定损失档纯函数（0.1 个百分点量化）
lib/ledger.js                      台账：SN 实物索引、内容哈希幂等、待认池、冲突检测/解除、签发闸门
lib/migration-inference.js        旧 SN 独推 / 双站打散混推 / 缺档混批推断 / 0.03 kW 核验
lib/migration-service.js           迁入应用门面（server.js 的 seeded 单例）
lib/history-scan.js                30 万条 O(n) 核验、序列号索引、并行分片合并
workers/train-worker.js            训练子进程（自带解析器，不接收名字→容量表）
workers/history-scan-worker.js      历史扫描 worker_threads 分片
public/index.html                  两个页签：混训页（原全部 ID 不变）+ 设备履历迁入页 + 凭据弹窗
public/app.js                      混训页交互
public/migration.js                迁入页交互（IIFE 隔离，避免与 app.js 全局绑定冲突）
public/styles.css                  暗色主题、页签、冲突卡、表格、扫描结果、凭据弹窗
scripts/test.js                    混训验收断言（22 项，含串台必须失败的负例）
scripts/migration-test.js          迁入全链路验收（48 项，含 HTTP）
scripts/ui-test.js                 混训页无头浏览器验收（17 项）
scripts/migration-ui-test.js       迁入页浏览器走查（46 项）
scripts/bench.js                   混训双核性能基准
scripts/history-bench.js           30 万条扫描 4 核基准（超 2000 ms 退出码非 0）
```
