import * as fs from "fs";
import * as path from "path";
import { DeploymentRecord } from "./deployment-types";

const DEPLOYMENTS_DIR = path.join(__dirname, "deployments");

export function getDeploymentFilePath(networkName: string): string {
  const safeNetwork = networkName.replace(/[^a-zA-Z0-9_-]/g, "-");
  return path.join(DEPLOYMENTS_DIR, `${safeNetwork}.json`);
}

/**
 * Merges `sections` into the network's deployment file (creating it if missing) and returns its path. Sections other
 * scripts recorded are kept, so re-running one script does not drop another's entries.
 */
export function saveDeploymentRecord(
  sections: Partial<DeploymentRecord>,
  networkName: string
): string {
  const targetPath = getDeploymentFilePath(networkName);
  const existing = fs.existsSync(targetPath) ? loadDeploymentResult(targetPath) : {};
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, `${JSON.stringify({ ...existing, ...sections }, null, 2)}\n`, "utf-8");
  return targetPath;
}

export function loadDeploymentResult(filePath: string): DeploymentRecord {
  const raw = fs.readFileSync(filePath, "utf-8");
  return JSON.parse(raw) as DeploymentRecord;
}
