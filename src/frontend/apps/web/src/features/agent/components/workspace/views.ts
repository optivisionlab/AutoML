import { Database, Lightbulb, Table2, Workflow, type LucideIcon } from "lucide-react";
import type { WorkspaceView } from "../../lib/workspace";

export const VIEW_ICONS: Record<WorkspaceView, LucideIcon> = {
  database: Database,
  workflow: Workflow,
  explanation: Lightbulb,
  dataset: Table2,
};
