import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export class PersistentStore {
  constructor(rootDir) {
    this.rootDir = rootDir;
    mkdirSync(rootDir, { recursive: true });
  }

  path(...segments) {
    return join(this.rootDir, ...segments);
  }

  readJson(relativePath, fallback = null) {
    const file = this.path(relativePath);
    if (!existsSync(file)) return fallback;
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`Corrupt JSON state file ${file}: ${error.message}`);
    }
  }

  writeJson(relativePath, data) {
    const file = this.path(relativePath);
    mkdirSync(dirname(file), { recursive: true });
    const temporaryFile = `${file}.tmp-${process.pid}-${randomUUID()}`;
    writeFileSync(temporaryFile, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(temporaryFile, file);
  }

  appendLine(relativePath, line) {
    const file = this.path(relativePath);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${line}\n`, "utf8");
  }
}
