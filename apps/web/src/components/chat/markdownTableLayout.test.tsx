import { describe, expect, it } from "vite-plus/test";

import { analyzeMarkdownTable, measureVisualUnits } from "./markdownTableLayout";

describe("measureVisualUnits", () => {
  it("counts CJK characters as two units and Latin characters as one", () => {
    expect(measureVisualUnits("Orca")).toBe(4);
    expect(measureVisualUnits("维度")).toBe(4);
    expect(measureVisualUnits("派发前防丢")).toBe(10);
    expect(measureVisualUnits("  协作   拓扑  ")).toBe(9);
  });
});

describe("analyzeMarkdownTable", () => {
  it("protects short CJK label columns and balances unequal multi-column tables", () => {
    const analysis = analyzeMarkdownTable([
      <thead key="head">
        <tr>
          <th>维度</th>
          <th>原版 T3 Code（文章靶子）</th>
          <th>
            Orca（<code>stablyai/orca</code>）
          </th>
          <th>我们的 T4 Code（昨天刚落地）</th>
          <th>结论</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>协作拓扑</td>
          <td>
            纯父子 RPC 树（<code>delegate_task</code>）
          </td>
          <td>SQLite Mailbox（Peer / Run / 群发）</td>
          <td>
            <strong>已突破父子树</strong>：<code>t4_thread_dispatch</code> 是平等 Peer
            会话间异步派单 + 自动唤醒，支持复用 <code>threadTaskId</code> 多轮协作
          </td>
          <td>方向完全对齐，没踩原版 T3 的坑</td>
        </tr>
        <tr>
          <td>派发前防丢</td>
          <td>有 Outbox</td>
          <td>相对弱（偏重派发后隔离）</td>
          <td>
            <strong>极强</strong>：<code>T4Sqlite</code> 原子 <code>reserve-before-dispatch</code> +{" "}
            <code>t4_thread_task_wakes</code> 冻结载荷 Outbox + 冷启动恢复
          </td>
          <td>我们更稳</td>
        </tr>
        <tr>
          <td>派发后防脏写 / 围栏</td>
          <td>较弱</td>
          <td>
            <strong>王牌</strong>：Task / Dispatch 分离 + <code>consumer_generation</code>
          </td>
          <td>
            <strong>核心机制已具备</strong>：<code>t4_thread_tasks</code> + per-round{" "}
            <code>t4_thread_task_rounds</code>（带请求指纹幂等）+ 严格 <code>targetRunId</code> 归属
            + <code>redirected</code> 检测 + 无锁 Stop Fencing &amp;{" "}
            <code>NotificationAdmission</code>
          </td>
          <td>
            <strong>不虚！</strong> <code>Task → Round → targetRunId</code> 本质就是轻量版
            Task/Dispatch 围栏
          </td>
        </tr>
        <tr>
          <td>防死循环 &amp; 人类刹车</td>
          <td>无跨会话深度保护</td>
          <td>
            <code>depth</code> + <code>stoppedThroughSequence</code>
          </td>
          <td>
            <strong>极强</strong>：<code>t4_thread_causal_budget</code>（跨跳追踪{" "}
            <code>MAX_CHAIN_DEPTH = 5</code> + 活跃依赖环检测）+{" "}
            <strong>Web/Desktop/Mobile 全端 Active Waits</strong> 实时可见与一键 Unwatch +{" "}
            <code>thread.stop</code> 联锁清理
          </td>
          <td>可控感与轻量化上我们甚至更干净</td>
        </tr>
      </tbody>,
    ]);

    expect(analysis.model.isSimpleMatrix).toBe(true);
    expect(analysis.columns).toHaveLength(5);

    const [dimCol, t3Col, orcaCol, t4Col, summaryCol] = analysis.columns;
    // Column 0 ("维度") keeps enough floor width so Chinese labels never shatter into 2-char stacks.
    expect(dimCol!.minPx).toBeGreaterThanOrEqual(110);
    expect(dimCol!.preferredPx).toBeGreaterThanOrEqual(120);
    // Dense T4 column gets the widest share without starving short columns.
    expect(t4Col!.preferredPx).toBeGreaterThan(orcaCol!.preferredPx);
    expect(orcaCol!.preferredPx).toBeGreaterThan(t3Col!.preferredPx);
    expect(summaryCol!.preferredPx).toBeGreaterThanOrEqual(160);

    // Wide 5-column table opts into comfortable scroll width, sticky col 0, expand, card view, and wide PNG export.
    expect(analysis.tableMinWidthPx).toBeGreaterThanOrEqual(960);
    expect(analysis.pngExportWidthPx).toBeGreaterThanOrEqual(960);
    expect(analysis.stickyFirstColumn).toBe(true);
    expect(analysis.canUseCardView).toBe(true);
    expect(analysis.canExpand).toBe(true);
  });

  it("keeps compact 2-column tables inside the chat lane without clutter", () => {
    const analysis = analyzeMarkdownTable([
      <thead key="head">
        <tr>
          <th>Name</th>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Model</td>
          <td>gpt-6.2-astra</td>
        </tr>
        <tr>
          <td>Effort</td>
          <td>medium</td>
        </tr>
      </tbody>,
    ]);

    expect(analysis.model.isSimpleMatrix).toBe(true);
    expect(analysis.tableMinWidthPx).toBeUndefined();
    expect(analysis.stickyFirstColumn).toBe(false);
    expect(analysis.canUseCardView).toBe(false);
    expect(analysis.canExpand).toBe(false);
  });

  it("falls back safely on irregular colspan or nested tables", () => {
    const irregular = analyzeMarkdownTable([
      <thead key="head">
        <tr>
          <th colSpan={2}>Merged</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>A</td>
          <td>B</td>
        </tr>
      </tbody>,
    ]);

    expect(irregular.model.isSimpleMatrix).toBe(false);
    expect(irregular.columns).toHaveLength(0);
    expect(irregular.canUseCardView).toBe(false);
  });
});
