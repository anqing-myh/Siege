/* Browser-side ONNX inference. Tongxuan and replay share xuantian 04. */
/* global importScripts, self, ort, SiegeEngine, NnAI */
'use strict';

const MODEL_URL = 'models/xuantian_04.onnx';
const WASM_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm';
const WASM_INTEGRITY = 'sha256-S4hMIDsPpI0Fe+MzLGVRP/hao8W93WlGrMD6t+zaAB0=';
const send = m => self.postMessage(m);

async function fetchBytes(url, options = {}) {
    const r = await fetch(url, { cache: 'force-cache', ...options });
    if (!r.ok) throw new Error(url + ' HTTP ' + r.status);
    return r.arrayBuffer();
}

// 档位：按标定到的 ms/访问（含树开销）从上往下取第一个满足的档。
// 这里只报档位，不报模型名 —— 徽章上的「xuantian 04·极」由页面拼，名字只有一处定义。
// 四档访问数（3.1.20）：顶档 1200 = 训练/自博弈/arena 的统一口径，别往上加 ⇒
// 1500/2000 那一段实测是"800 以上一条测不出差异的浅坡"（NOTES：n=50 阶梯 1200→1500 = 0±7.5pp、
// 1200→2000 = +4pp±8pp），买不到棋力，只会吃掉 3 秒的余量、把边缘机器整档挤下去。
// budgetMs 全部 3000：nn_ai.js 的搜索循环卡 budget*0.8 ⇒ 单手最坏 2.4 s 一定返回。
const TIERS = [
    { name: '极', simsMax: 1200, budgetMs: 3000 },
    { name: '高', simsMax: 800, budgetMs: 3000 },
    { name: '中', simsMax: 400, budgetMs: 3000 },
    { name: '初', simsMax: 150, budgetMs: 3000 }
];
const TIER_FIT_MS = 2400;      // "跑得完"的判据：实测 ms/访问 × 该档 sims ≤ 搜索自己的截止线（3000×0.8）

let net;
let plan = TIERS[TIERS.length - 1];
let initPromise;

async function initOrt() {
    importScripts('ort/ort.wasm.min.js', 'siege_engine.js', 'nn_ai.js');
    E = self.SiegeEngine;
    NN = self.NnAI;
    const isolated = self.crossOriginIsolated;
    const threads = isolated ? Math.max(1, Math.min(4, navigator.hardwareConcurrency || 1)) : 1;
    ort.env.wasm.proxy = false;
    ort.env.wasm.numThreads = threads;
    ort.env.logLevel = 'error';
    const [wasm, model] = await Promise.all([
        fetchBytes(WASM_URL, { mode: 'cors', credentials: 'omit', integrity: WASM_INTEGRITY }),
        fetchBytes(MODEL_URL)
    ]);
    // Keep the small version-matched loader local; only the WASM bytes come from the CDN.
    ort.env.wasm.wasmBinary = wasm;
    ort.env.wasm.wasmPaths = { mjs: new URL('ort/ort-wasm-simd-threaded.mjs', self.location.href).href };
    const session = await ort.InferenceSession.create(model, {
        graphOptimizationLevel: 'all', executionProviders: ['wasm']
    });
    net = NN.createOrtNet(ort, session);
    return { threads, isolated };
}

let E, NN;

async function calibrate(n) {
    const st = E.newGame();
    st.currentPlayer = 1;
    let msPerSim = 12;
    const probe = await NN.chooseAction(st, 1, { net: n, budgetMs: 400, simsMax: 60, cPuct: 1.5 });
    if (probe && probe.meta && probe.meta.sims >= 5) {
        msPerSim = Math.max(0.2, probe.meta.ms / probe.meta.sims);
    }
    plan = TIERS.find(t => msPerSim * t.simsMax <= TIER_FIT_MS) || TIERS[TIERS.length - 1];
    return msPerSim;
}

async function init() {
    const env = await initOrt();
    const msPerSim = await calibrate(net);
    send({ type: 'status', phase: 'ready', info: { ...env, ...plan, msPerSim } });
}

/*
 * 对弈温度（3.2.1 定三段 0.40/0.15/0.05；**3.2.4 开局段收到 0.30**，3.1.20 那版是 0.50/0.25/0.05）。
 * 只作用于**实际落子**的采样，不改搜索、不改任何读数。
 *   ply < 12        τ=0.30  开局布局近似等价，留一点多样性即可；训练数据这一段用的是 τ_open=1.0 / OPEN_PLIES=12
 *                          （engine/gen_selfplay.js 口径），⇒ 0.30 比生成时的对手更稳，不至于昏招。
 *   12 ≤ ply < 24   τ=0.15  中盘：走歪一手是亏，不是输。
 *   ply ≥ 24        τ=0.05  后半盘：面积已经开始定型，一步错就是翻脸 ⇒ 基本回到 argmax。
 * 24 这个界（3.2.1 从 36 提前）＝ 双方各下满 12 手之后；实测对局中位 41 手（qv24/qv16 vs B1 共 800 局：
 * P10 28、P75 46、P90 51、max 70）⇒ 大部分对局的后一半都落在 τ=0.05 这一段。
 * 顺带：短于 28 手就打完的那些局是靠"一步制胜 / 全灭保地盘"两条规则判定收尾的，而那两条压根不经过采样。
 * 档位系数 1 / 0.8 / 0.6 / 0.4（3.2.1 定，取代原来的 min(1, simsMax/1200)）：慢档的访问分布本身就抖，
 * 同一个 τ 在抖的分布上会被放大 ⇒ 弱机器上温度自动收着。实测 184 组真访问分布（NOTES §82）：
 * 开局偏离 极 84.9% / 高 77.4% / 中 48.3% / 初 28.6%，ΔQ 全表在 ±0.006 内（走歪≠走坏）。
 * 旧式按比例缩放还有个坑：初档后半盘 τ=0.006 时 Math.pow(150,166.7) 溢出成 Infinity，
 * 抽取循环拿 NaN 比大小永不命中 ⇒ 14% 的局面静默退化成 argmax。现在最低 τ=0.02，不再溢出。
 */
function playTemp(state) {
    // turnCount 来自消息里的状态快照（主线程 cloneState 出来的）；缺字段就当开局，宁可多给一点多样性
    const tc = state.turnCount > 0 ? state.turnCount : 1;
    const ply = (tc - 1) * 2 + (state.currentPlayer === 0 ? 0 : 1);
    const base = ply < 12 ? 0.30 : ply < 24 ? 0.15 : 0.05;
    const f = plan.simsMax >= 1200 ? 1 : plan.simsMax >= 800 ? 0.8 : plan.simsMax >= 400 ? 0.6 : 0.4;
    return +(base * f).toFixed(3);
}

async function think(state, id) {
    const player = state.currentPlayer;
    const legal = E.legalActions(state, player);
    if (!legal.length) { send({ type: 'error', id, message: '无合法着法' }); return; }
    // 取不到权重就抛给外层 catch ⇒ 主线程照旧走"回退规则 AI + 徽章说明"，不在这里编一个弱手。
    const n = net;
    const temp = playTemp(state);
    const r = await NN.chooseAction(state, player, {
        net: n, budgetMs: plan.budgetMs, simsMax: plan.simsMax, cPuct: 1.5, temp: temp
    });
    if (!r || !r.moves || !r.wallDir) { send({ type: 'error', id, message: '搜索无结果' }); return; }
    send({ type: 'result', id, value: { moves: r.moves, wallDir: r.wallDir }, meta: r.meta });
}

// ---------- 复盘分析通道 ----------
/*
 * 与对局通道共用 worker，但复盘读数**恒取冠军那份权重**（与所选难度无关，见 netReadouts）；
 * 结果走自己的 {type:'analysis'|'suggestion'} + id，
 *
 * 折线的语义 = **静态形势判断**：每帧只取"这个局面 + 本帧行棋方"的网络预报，不搜索（3.1.6 用户拍板）。
 * 为什么不搜：旧版每帧跑 400 访问，而那次搜索的产物一个都没进这两条读数 —— pw 用的是根上的一次前向
 * （nn_ai.js:411 `meta.rootV = ev.v`，且折线通道连 topK 都不传 ⇒ rootV 恒 undefined、
 * 必然走 netReadouts 的补前向分支）。等于花 400 倍的钱买 1 个不来自那 400 倍的钱的数。
 * 删掉之后整局 30–60 帧从 ~19s 掉进 1s 内，一次画完。
 *
 * 两个已知代价写进 NOTES §54，别再当故障查：
 *  1) 折线偏平。value 头是 L2 训出来的**条件均值**，最优解就是把领先与落后都往 50% 收（§50.3 那条警告）。
 *     换到分析头（3.1.17）不消除它：那一步只把**斜率**从 0.84 修回 1.00（差距不再被夸大 ~19%）、
 *     R² 从 0.51 提到 0.60；条件均值的收缩本身是目标函数决定的，只能换口径（已否决）不能换网络。
 *  2) 「一方走完好手之后胜率反而上一格」会长期存在：走前那一帧含"他可能走歪"的平均，
 *     走后那一帧是兑现之后的局面，台阶就是那份差价。要抹掉只能换成"最好可达"口径（本轮已否决）。
 */
const REPLAY = { budgetMs: 900, simsMax: 400, topK: 3, cPuct: 1.5 };   // 当前帧首选：这个必须留树，它答的是"棋"不是"形势"

/*
 * 规则面积差：口径与判定都在 siege_engine 的 areaRaceDiff 里
 * （每格判给「BFS 步数更少」的一方，取差；单位=格，正=视角方多；与训练编码 plane 9 同一套邻接）。
 * 3.1.15 起它曾**直接**当面积条读数；3.1.21 起它只是下面那条校准的**一个自变量**（系数 A1）。
 * 单用它不够：这条免费规则在离策略池上的组内 R² 只有 0.080(ply12) / 0.102(ply24)（交叉验证 0.064 / 0.093），
 * 而专门为面积训的那只头（gen008C，跑满 20 轮）也只有 +0.064 ⇒ 面积信息的大头不在这条规则里，在 value 头里。
 */
// 薄封装（不写成 `const ruleAreaDiff = E.areaRaceDiff`）：依赖没挂载时 E 是 undefined，
// 模块作用域上直接取属性会让整个 Worker 静默死在脚本求值阶段 —— 那正是本文件从头防的那类故障。
function ruleAreaDiff(state, p) { return E.areaRaceDiff(state, p); }

/*
 * 面积条 = 两特征线性校准的**预报**（3.1.21 起用这条线，NOTES §73）：
 *   期望最终面积差(格) = A0 + A1·规则归属差(格) + A2·value
 * value 是冠军网络 value 头那个 ±1 的原始数（不是 (v+1)/2 的胜率）。取不到权重时退化到
 *   期望最终面积差(格) = B0 + B1·规则归属差(格)
 *
 * 3.2.5 换了系数来源（NOTES §91）：不再用"757 个离策略局面 + 随机续局均值 ȳ"，改成
 * **gen015 的 64,640 条冻结验证行**（sp_gen015_w11/w12，`--val-files` 进过任何训练池之前就被扣下 ⇒
 * 对权重也是样本外），标签 = **本行所属局的真实终局面积差**，分档点由 5 折 CV 从 9 组候选里选出来。
 *   口径与 ȳ 那版不同，但**系数可比**：单局结果 = 期望 + 一项与两个预报量都正交的噪声 ⇒ OLS 系数仍是
 *   同一个期望的无偏估计；被压低的只是可达 R²。所以这里的 CV=0.0721 **不能**与当年 ȳ 口径的
 *   0.141/0.392 并排比（§71/§72/§90.2 三处都在说这件事）。同批行上真·样本外（一个 lane 拟合、另一个检验）0.0687。
 *   复现：`NETS=model_g14_a1.onnx node engine/area_head_eval.js`（NOTES §90.2 那把尺，含逐行局面重建自检）。
 *
 * 换冠军要不要重拟系数：**实测不用**。同一分档下 xuantian 04(gen014_a1) 与 gen015_a1 的 A2 是
 *   21.32/19.87、11.37/11.92、5.86/6.14（A1 也几乎重合），CV 差 0.0004 ⇒ 两份权重吃的是同一个 trunk，
 *   晋升不跟着换数。真换代（结构/口径变了）才要重跑那条拟合。
 * 为什么分三档：规则项的权重随对局进行单调变大（A1 = 0.0285 → 0.2755 → 0.3160），value 项让位
 *   （A2 = 21.32 → 11.37 → 5.86）⇒ 一份全局系数不可能两头都对。
 * 3.1.21 那条"⚠ 尾段偏平"到此为止：当年只在 12/24 两个点量过，30 手以后全是外推；现在 30+ 单独立档，
 *   同批行上 42 手以后的 R² 从 0.246 抬到 **0.377**、MAE 4.6 → **3.9 格**，24–41 段 0.249 → 0.272。
 * 两个特征谁在出力（同一分档、同一批行的消融 CV）：规则+值 0.0721 ｜ 仅 value 0.0664 ｜ 仅规则 0.0471。
 *   ⇒ 面积信息主要住在 value 头里，但两条高度重叠（合起来只比 value 单用多 0.006）；规则项仍要留着，
 *   一是拿不到权重时那条退化式还能给 0.047，二是它管的是"哪几格有争议"这种逐格结构，value 头给不出。
 */
const AREA_CAL = [
    { below: 18, pair: [-2.30, 0.0285, 21.32], solo: [0.34, 0.1942] },
    { below: 30, pair: [0.12, 0.2755, 11.37], solo: [0.45, 0.5509] },
    { below: Infinity, pair: [-0.04, 0.3160, 5.86], solo: [0.15, 0.5627] }
];

function plyOf(state, p) {
    const tc = state.turnCount > 0 ? state.turnCount : 1;
    return (tc - 1) * 2 + (p === 0 ? 0 : 1);
}

// 规则项是这条预报的主心骨（三档的系数都把它当必要项拟合）⇒ 它算不出来就返回 null，
// 宁可面板写"未定"也不给一个偏掉截距的数。value 缺才允许退回单特征那条。
function areaForecast(state, p, ruleCells, v) {
    if (!Number.isFinite(ruleCells)) return null;
    const bucket = AREA_CAL.find(b => plyOf(state, p) < b.below) || AREA_CAL[AREA_CAL.length - 1];
    const cells = Number.isFinite(v)
        ? bucket.pair[0] + bucket.pair[1] * ruleCells + bucket.pair[2] * v
        : bucket.solo[0] + bucket.solo[1] * ruleCells;
    return Math.max(-48, Math.min(48, cells));   // 48 = 主线程 RP_CELL_MAX（Worker 拿不到页面常量，改那边要改这里）
}

// 一帧的网络读数：pw=胜率(0..1，行棋方视角)，ac=期望最终面积差(格，正=行棋方多)。任一缺 ⇒ null。
// rootV 的契约：只有"这一搜本身就是冠军权重跑的"才许传进来（现在唯一供者是 runSuggest）⇒ 省一次前向，
// 且同一局面在折线与当前帧上必然是同一个数。传错网络=rootV 就是别份权重的读数（探针会抓到）。
async function netReadouts(state, p, rootV) {
    let v = rootV;
    if (!Number.isFinite(v)) {
        const n = net;
        try { v = (await n.evaluate(state, p)).v; } catch (err) { v = NaN; }
    }
    const pw = Number.isFinite(v) ? Math.min(1, Math.max(0, (v + 1) / 2)) : null;
    let rule = null;
    try { rule = ruleAreaDiff(state, p); } catch (err) { /* 单帧算失败不打断整局判读：这帧 ac 留空，面板写"未定"，不编数 */ }
    return { pw, ac: areaForecast(state, p, rule, v) };
}

/*
 * 单帧判读：终局帧给写在局面里的真值；其余帧 = 一步制胜探测 + 两次前向。
 * 规则判定只保留这一条：存在一步制胜 ⇒ 胜率是**判定**的 100%，不是估计，前端因此不画"预报"字样。
 * 它不碰网络（对 K≈39 个着法各做一次 apply + terminalInfo），是纯引擎运算，保留的代价约几毫秒。
 * 反方向的「怎么都输」不证：那要把每个己方着法之后对手的每个应手都探一遍（O(K²)，
 * nn_ai.js 的 oppCanWinNext），而真到那种局面 value 头本来就报得极低、后面终局帧还会给真值 ——
 * 花整条折线的预算换一帧的确定性不值得。
 */
async function analyzeFrame(state) {
    const p = state.currentPlayer;
    const t = E.terminalInfo(state);
    if (t) return { solved: t.winner === 'draw' ? 0 : (t.winner === p ? 1 : -1),
                    rc: p === 0 ? t.s0 - t.s1 : t.s1 - t.s0, over: true };
    let solved = 0;
    const legal = E.legalActions(state, p);
    if (legal.length && NN.findImmediateWin(state, p, legal)) solved = 1;
    const { pw, ac } = await netReadouts(state, p);
    return { solved, pw, ac };
}

/*
 * 逐帧回流（partial:true, index:i）：现在一帧毫秒级，整局一瞬攒完，看起来就是"一次画完"。
 * 仍然保留逐条发 + 帧间 setTimeout(0)：一是保住"边算边亮"的旧行为（大棋谱不至于整块白一下），
 * 二是让出事件循环，别让整局任务把"翻一手"发的 suggest 排在后面。
 */
async function runAnalyze(states, id) {
    for (let i = 0; i < states.length; i++) {
        let value;
        try {
            value = await analyzeFrame(states[i]);
        } catch (err) {
            value = { solved: 0, failed: (err && err.message) || String(err) };
        }
        send({ type: 'analysis', id, partial: true, index: i, value });
        await new Promise(r => setTimeout(r, 0));
    }
    send({ type: 'analysis', id, done: true });
}

/*
 * 整局搜索判读（第二遍）：静态判读先秒出整条线，这一遍在后台逐帧跑一棵 400 访问的树，
 * 把**胜率**替换成"搜索认为的期望"：V_root = Σ N(s,a)·Q(s,a) / Σ N(s,a)，再 (V+1)/2。
 * 面积条**不被这一遍覆盖**（3.1.21）：它的口径是"A0+A1·规则归属 + A2·静态 value"那个线性式，
 * 系数就是在静态 value 上拟合的 ⇒ 往里灌 V_root 等于拿 A 的尺量 B 的数。实测搜索对面积的增益也只有
 * CV R² +0.02 这个量级（0.312→0.329，§72 六），换不到"两条各自多跑一遍"的钱。
 * 唯一保留的例外是规则判定帧（solved）：那时胜负已定，"期望最终面积差"就是被迫那一手走完后的
 * 规则归属差，是个近乎真值的数，不是估计。
 * 只服务复盘折线/形势条，不参与对弈；终局帧跳过（真值已经在 values 里）。
 */
async function areaAfter(state, p, action) {
    try {
        const s = E.cloneState(state);
        E.applyAction(s, p, action);
        // 必须在 child 自己的行棋方视角下算：根方刚走完这一手，child 的行棋方是对手，
        // 从根方视角算等于白送一个 tempo、读数系统性偏正。零和恒等式取负换回根方视角。
        return -ruleAreaDiff(s, s.currentPlayer);
    } catch (err) { return null; }
}

async function searchFrame(state) {
    const p = state.currentPlayer;
    // 与折线同一份权重（冠军）：这一遍的产物会**覆盖**静态读数画在同一条线上，混两个口径等于造假。
    const n = net;
    const r = await NN.chooseAction(state, p, {
        net: n, budgetMs: REPLAY.budgetMs, simsMax: REPLAY.simsMax, cPuct: REPLAY.cPuct, rootDist: true
    });
    if (!r || !r.meta) return null;
    const m = r.meta;
    if (m.solved) {
        // 规则判定帧：胜率是判定值不是估计；面积给"被迫那一手走完后"的规则归属差（见上：这条是近乎真值）
        return { pw: m.solved > 0 ? 1 : 0,
                 ac: m.bestAction != null ? await areaAfter(state, p, m.bestAction) : null,
                 solved: m.solved, searched: true };
    }
    const dist = m.rootDist || [];
    const tot = dist.reduce((s, x) => s + x.n, 0);
    if (!tot) return null;
    let vWin = 0;
    for (const x of dist) vWin += (x.n / tot) * x.q;
    return { pw: (vWin + 1) / 2, searched: true };
}

async function runSearchAnalyze(states, id) {
    for (let i = 0; i < states.length; i++) {
        let value = null;
        try {
            if (!E.terminalInfo(states[i])) value = await searchFrame(states[i]);
        } catch (err) { value = null; }
        send({ type: 'searchAnalysis', id, partial: true, index: i, value });
        await new Promise(r => setTimeout(r, 0));
    }
    send({ type: 'searchAnalysis', id, done: true });
}

async function runSuggest(state, id) {
    const player = state.currentPlayer;
    // 首选恒出在冠军那份权重上（复盘答的是"该怎么走"，与你这局玩的是哪档无关），
    const champ = net;
    const r = await NN.chooseAction(state, player, {
        net: champ, budgetMs: REPLAY.budgetMs, simsMax: REPLAY.simsMax, cPuct: REPLAY.cPuct, topK: REPLAY.topK
    });
    if (!r) { send({ type: 'suggestion', id, error: '无合法着法' }); return; }
    // 前三选与读数同一份权重（冠军）⇒ 本手这一搜顺带出的 rootV 就是读数，口径天然一致（见 netReadouts）。
    // 本手这一搜顺带出的读数：主线程立刻拿去画形势条，不用等整局判读跑到这一帧。
    // cfg 是给面板标题报口径用的（sims 上限/PUCT 常数/预算），规则判定帧也带上
    const rd = await netReadouts(state, player, r.meta && r.meta.rootV);
    r.meta = Object.assign({}, r.meta, rd, { cfg: { simsMax: REPLAY.simsMax, budgetMs: REPLAY.budgetMs, cPuct: REPLAY.cPuct } });
    send({ type: 'suggestion', id, value: { moves: r.moves, wallDir: r.wallDir }, meta: r.meta });
}

self.onmessage = function ({ data }) {
    const { state, id, warmup, analyze, searchAnalyze, suggest, states } = data || {};
    if (!initPromise) {
        initPromise = init().catch(err => {
            send({ type: 'status', phase: 'failed', message: err.message || String(err) });
            throw err;
        });
    }
    const job = analyze ? () => runAnalyze(states, id)
        : searchAnalyze ? () => runSearchAnalyze(states, id)
        : suggest ? () => runSuggest(state, id)
        : !warmup && state ? () => think(state, id) : () => {};
    initPromise.then(job).catch(err => {
        const error = err.message || String(err);
        if (!warmup) send({ type: analyze ? 'analysis' : searchAnalyze ? 'searchAnalysis' : suggest ? 'suggestion' : 'error', id, error, message: error });
    });
};
