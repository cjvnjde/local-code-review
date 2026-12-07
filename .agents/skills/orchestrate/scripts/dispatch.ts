// Print the native spawn_agent arguments for one role and a brief on stdin.
import { readFile } from "node:fs/promises";

async function main() {
  const [role, taskName] = Bun.argv.slice(2);
  if (
    !role ||
    !/^[a-z]+$/.test(role) ||
    !taskName ||
    !/^[a-z0-9_]+$/.test(taskName)
  ) {
    throw new Error("Usage: dispatch.ts <role> <task_name> < brief.txt");
  }

  const asset = new URL(`../assets/roles/${role}.md`, import.meta.url);
  const source = await readFile(asset, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(source);
  if (!match) throw new Error(`Missing role frontmatter in ${role}.md`);
  const settings = Bun.YAML.parse(match[1]);
  if (
    !settings ||
    typeof settings !== "object" ||
    !("model" in settings) ||
    !("reasoning_effort" in settings)
  ) {
    throw new Error(`Missing model or reasoning effort in ${role}.md`);
  }
  const { model, reasoning_effort } = settings;
  const instructions = match[2].trim();
  if (
    typeof model !== "string" ||
    !model.trim() ||
    typeof reasoning_effort !== "string" ||
    !reasoning_effort.trim() ||
    !instructions
  ) {
    throw new Error(`Missing model, effort or instructions in ${role}.md`);
  }

  const brief = (await Bun.stdin.text()).trim();
  if (!brief) throw new Error("Supply a self-contained assignment on stdin.");
  console.log(
    JSON.stringify(
      {
        task_name: taskName,
        model,
        reasoning_effort,
        fork_turns: "none",
        message: [`Role: ${role}`, source.trim(), "Assignment", brief].join(
          "\n\n",
        ),
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
