#!/usr/bin/env node

import { writeFile } from "node:fs/promises";
import { Command } from "commander";
import {
  cliClaimSpace,
  cliExportAudit,
  cliList,
  cliReplay,
  cliShow,
  cliWatchInbox,
} from "../src/sdk/cli-shim.js";

const program = new Command();

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

program
  .name("woh")
  .description("后勤工单中枢命令行客户端")
  .version("0.1.0")
  .showSuggestionAfterError();

program
  .command("claim")
  .description("由工程师认领工单空间")
  .argument("<space_id>", "工单空间 ID")
  .argument("<engineer_id>", "工程师 ID")
  .action(async (spaceId: string, engineerId: string) => {
    printJson(await cliClaimSpace(spaceId, engineerId));
  });

program
  .command("list")
  .description("列出工单及其空间状态")
  .action(() => printJson(cliList()));

program
  .command("show")
  .description("查看一个空间、工单及步骤")
  .argument("<space_id>", "工单空间 ID")
  .action((spaceId: string) => printJson(cliShow(spaceId)));

program
  .command("replay")
  .description("按顺序回放一个空间的状态与步骤")
  .argument("<space_id>", "工单空间 ID")
  .action((spaceId: string) => printJson(cliReplay(spaceId)));

program
  .command("export-audit")
  .description("导出工单空间审计包")
  .argument("<space_id>", "工单空间 ID")
  .option("-f, --format <format>", "json 或 csv", "json")
  .option("-o, --output <path>", "写入文件；省略则输出到 stdout")
  .action(async (spaceId: string, options: { format: string; output?: string }) => {
    if (options.format !== "json" && options.format !== "csv") {
      throw new Error("WOH_INVALID_ARGUMENT: --format must be json or csv");
    }
    const content = cliExportAudit(spaceId, options.format);
    if (options.output) {
      await writeFile(options.output, content, "utf8");
      printJson({ space_id: spaceId, format: options.format, output: options.output });
      return;
    }
    process.stdout.write(content.endsWith("\n") ? content : `${content}\n`);
  });

program
  .command("inbox-watch")
  .description("监听 File Drop 工单目录")
  .option("-d, --dir <path>", "工单 JSON 目录", "./data/inbox")
  .action(async (options: { dir: string }) => {
    const close = await cliWatchInbox(options.dir, {}, (result) => {
      printJson({ event: "workorder_ingested", ...result });
    });
    printJson({ event: "inbox_watching", dir: options.dir });
    await new Promise<void>((resolve) => {
      const stop = () => {
        close();
        resolve();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  });

try {
  await program.parseAsync(process.argv);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
