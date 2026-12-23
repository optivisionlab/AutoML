"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Cable } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";
import type { DatabaseConnection } from "@/core/api/databaseConnectionApi";
import ConnectionForm, { type ConnectionSavedEvent } from "./ConnectionForm";

export type { ConnectionSavedEvent };

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Có = sửa kết nối này; không có = tạo mới. */
  connection?: DatabaseConnection | null;
  onSaved: (event: ConnectionSavedEvent) => void;
};

export default function ConnectionFormDialog({ open, onOpenChange, connection, onSaved }: Props) {
  const t = useTranslations("DatabaseConnections");
  const savingRef = useRef(false);
  const onSavingChange = useCallback((saving: boolean) => {
    savingRef.current = saving;
  }, []);

  // Đóng dialog = form mới ngay, không đợi hiệu ứng đóng xong: mật khẩu không nằm lại trong state.
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!open) setRound((n) => n + 1);
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={(next) => !savingRef.current && onOpenChange(next)}>
      <DialogContent className="automl-dialog-content flex max-h-[calc(100dvh-2rem)] max-w-2xl flex-col gap-0">
        {/* key theo id chứ không theo object: danh sách tải lại nền không được xoá thứ người dùng đang gõ. */}
        <ConnectionForm
          key={`${connection?.id ?? "new"}:${round}`}
          connection={connection}
          onSaved={(event) => {
            onSaved(event);
            onOpenChange(false);
          }}
          onCancel={() => onOpenChange(false)}
          onSavingChange={onSavingChange}
          header={
            <DialogHeader className="automl-dialog-header shrink-0">
              <div className="automl-dialog-kicker">
                <Cable className="h-5 w-5" />
              </div>
              <DialogTitle className="automl-dialog-title mt-2">
                {connection ? t("form.editTitle") : t("form.createTitle")}
              </DialogTitle>
              <DialogDescription className="automl-dialog-description">
                {connection ? t("form.editDescription") : t("form.createDescription")}
              </DialogDescription>
            </DialogHeader>
          }
        />
      </DialogContent>
    </Dialog>
  );
}
