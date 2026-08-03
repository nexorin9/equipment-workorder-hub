/**
 * tests/unit/api-openapi.test.ts
 *
 * Task 39 · OpenAPI 契约 + /docs 暴露测试
 *
 * 目标:
 *  - /openapi.json 自动暴露,且 paths 含 /workorders /spaces /learnings /audit 4 个根路径。
 *  - /docs 返回 swagger-ui HTML 页面(200 + text/html)。
 *  - info.title 为"后勤工单中枢 API";tags 已按业务模块分组。
 *  - 添加至少 1 个额外断言:info.version=0.1.0。
 *
 * 该测试不依赖真实 DB / inbox,用相同的 mkdtemp freshApp 模式保护运行环境。
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildServer } from "../../src/api/server.js";
import { __resetSpaces } from "../../src/runtime/space.js";

async function freshApp(t: Parameters<typeof test>[1] extends (t: infer T) => unknown ? T : never) {
  const root = await mkdtemp(join(tmpdir(), "woh-openapi-"));
  process.env.WOH_DB_PATH = join(root, "woh.db");
  process.env.WOH_AUTH_DISABLED = "1";
  process.env.WOH_INBOX_DIR = join(root, "inbox");
  process.env.WOH_OUTBOX_DIR = join(root, "outbox");
  process.env.WOH_LEARNINGS_ROOT = "./fixtures/learnings";
  __resetSpaces();
  const app = await buildServer({
    authEnabled: false,
    inboxDir: process.env.WOH_INBOX_DIR,
    learningsDir: process.env.WOH_LEARNINGS_ROOT,
  });
  t.after(async () => {
    await app.close();
    __resetSpaces();
    await rm(root, { recursive: true, force: true });
  });
  return app;
}

test("openapi: /openapi.json 含 4 业务根路径 + info 标题 + tags", async (t) => {
  const app = await freshApp(t);

  const spec = await app.inject({ method: "GET", url: "/openapi.json" });
  assert.equal(spec.statusCode, 200, spec.body);
  assert.match(spec.headers["content-type"] ?? "", /application\/json/);

  const body = spec.json() as {
    openapi: string;
    info: { title: string; version: string; description: string };
    tags: { name: string; description: string }[];
    paths: Record<string, unknown>;
  };

  // 1) openapi 版本
  assert.equal(body.openapi, "3.0.3");

  // 2) info 标题与版本(3 秒电梯测试:用户能立刻知道这是 WOH API)
  assert.equal(body.info.title, "后勤工单中枢 API");
  assert.equal(body.info.version, "0.1.0");
  assert.ok(body.info.description.includes("医院设备维保工单"), "description 应解释使用场景");

  // 3) tags 分组存在:workorders / spaces / events / learnings / audit / system
  const tagNames = body.tags.map((tag) => tag.name);
  for (const required of ["workorders", "spaces", "events", "learnings", "audit", "system"]) {
    assert.ok(tagNames.includes(required), `tags 应包含 '${required}',实际: ${tagNames.join(",")}`);
  }

  // 4) paths 含 4 个业务根路径 + system 的 2 个健康检查
  const pathKeys = Object.keys(body.paths).sort();
  for (const path of ["/workorders", "/spaces", "/learnings", "/audit/{space_id}"]) {
    assert.ok(
      pathKeys.some((p) => p === path || p.startsWith(path)),
      `paths 应包含 '${path}',实际: ${pathKeys.join(",")}`,
    );
  }

  // 5) /workorders POST 含 summary(说明 swagger 已收集到该路由的 schema)
  assert.ok(body.paths["/workorders"], "/workorders 路径应存在");
  const workorderPath = body.paths["/workorders"] as { post?: { summary?: string; tags?: string[] } };
  assert.ok(workorderPath.post, "/workorders 应有 POST 方法");
  assert.equal(workorderPath.post?.tags?.[0], "workorders");
  assert.ok((workorderPath.post?.summary ?? "").length > 0, "POST /workorders summary 不应为空");
});

test("openapi: /docs 返回 swagger-ui HTML 页面", async (t) => {
  const app = await freshApp(t);

  const docs = await app.inject({ method: "GET", url: "/docs" });
  assert.equal(docs.statusCode, 200, docs.body);
  assert.match(
    docs.headers["content-type"] ?? "",
    /text\/html/,
    `/docs 应为 HTML,实际 content-type=${docs.headers["content-type"]}`,
  );

  // swagger-ui 默认 index.html 含 <!doctype html> 与 swagger-ui / window.ui 等关键字
  // 这里只检最低限度的结构,具体 UI bundle 由 swagger-ui 自身提供。
  assert.match(docs.body, /<(!doctype|html)/i);
});

test("openapi: spaces /claim /complete /handOff /replay 路径均被收集", async (t) => {
  const app = await freshApp(t);
  const spec = await app.inject({ method: "GET", url: "/openapi.json" });
  const body = spec.json() as { paths: Record<string, Record<string, unknown>> };

  const spacesPaths = Object.keys(body.paths).filter((p) => p.startsWith("/spaces/")).sort();
  for (const expected of ["/spaces/{id}", "/spaces/{id}/claim", "/spaces/{id}/complete", "/spaces/{id}/handOff", "/spaces/{id}/replay"]) {
    assert.ok(
      spacesPaths.includes(expected),
      `应暴露 ${expected},实际: ${spacesPaths.join(",")}`,
    );
  }
});

test("openapi: securitySchemes 暴露 X-API-Key", async (t) => {
  const app = await freshApp(t);
  const spec = await app.inject({ method: "GET", url: "/openapi.json" });
  const body = spec.json() as {
    components: {
      securitySchemes: Record<string, { type: string; in: string; name: string }>;
    };
  };
  assert.ok(body.components?.securitySchemes?.ApiKey, "应暴露 ApiKey securityScheme");
  assert.equal(body.components.securitySchemes.ApiKey.type, "apiKey");
  assert.equal(body.components.securitySchemes.ApiKey.in, "header");
  assert.equal(body.components.securitySchemes.ApiKey.name, "X-API-Key");
});
