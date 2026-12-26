import { createSignal, createEffect } from "solid-js";
import { viewAccountKey, viewPreference, saveViewPreference } from "../../services/viewSession.js";
import {
  cleanupAdminDialogues,
  prepareAdminBackup,
  getAdminDataStats,
  uploadAdminBackup,
} from "../../../features/administration/services/adminDataApi.js";
export function createAdminDataController(options) {
  const [dataStats, setDataStats] = createSignal(null);
  const [statsLoading, setStatsLoading] = createSignal(false);
  const [statsError, setStatsError] = createSignal(null);
  const [dataBusy, setDataBusy] = createSignal(false);
  const [restore, setRestore] = createSignal(null);
  const [retentionDays, setRetentionDaysSignal] = createSignal(
    viewPreference(viewAccountKey(options.profile), "additional.retentionDays", "30"),
  );
  const setRetentionDays = value => {
    setRetentionDaysSignal(value);
    saveViewPreference(viewAccountKey(options.profile), "additional.retentionDays", value);
  };
  createEffect(
    () => [viewAccountKey(options.profile)],
    ([id]) => {
      if (id != null) setRetentionDaysSignal(viewPreference(id, "additional.retentionDays", "30"));
    },
  );
  const [pendingConfirmation, setPendingConfirmation] = createSignal(null);
  let statsRequestRevision = 0;
  const loadDataStats = async () => {
    const revision = ++statsRequestRevision;
    setStatsLoading(true);
    setStatsError(null);
    try {
      const stats = await getAdminDataStats();
      if (revision !== statsRequestRevision) return;
      setDataStats(stats);
      setRestore(stats.restore);
    } catch (error) {
      if (revision !== statsRequestRevision) return;
      // A transient refresh failure must not discard the last successful metrics.
      if (error.status === 401 || error.status === 403) setDataStats(null);
      setStatsError({
        message: error.message || "Не удалось получить статистику.",
        needsLogin: error.status === 401 || error.status === 403,
      });
    } finally {
      if (revision === statsRequestRevision) setStatsLoading(false);
    }
  };
  const loginForStats = () => {
    // Переходим только после явного действия пользователя.
    localStorage.removeItem("uknowapp-auth");
    sessionStorage.removeItem("uknowapp-auth");
    window.location.assign("/");
  };
  createEffect(
    () => [options.auth, options.profile?.role, options.page, loadDataStats],
    () => {
      if (options.auth && options.profile?.role === "admin" && options.page === "additional")
        void loadDataStats();
    },
  );
  // Статус восстановления сохраняется при смене страницы и роли.
  createEffect(
    () => [options.restoreFlow.phase, options.auth, options.page],
    () => {
      if (["completed", "failed"].includes(options.restoreFlow.phase) &&
          options.auth && options.page === "additional") void loadDataStats();
    },
  );
  const downloadAdminFile = async (kind) => {
    if (dataBusy()) return;
    setDataBusy(true);
    try {
      const { url, skipped } = await prepareAdminBackup(kind);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download =
        {
          full: "uknowapp-full-backup.zip",
          database: "uknowapp-backup.sqlite3",
          media: "uknowapp-media.zip",
        }[kind] || "uknowapp-backup";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      options.notify(kind === "full" && skipped > 0
        ? "Резервная копия создана. Скачивание запущено. База данных сохранена полностью. Пропущено медиафайлов: " + skipped
        : "Резервная копия создана. Скачивание запущено.");
    } catch (error) {
      options.setError(error.name === "AbortError"
        ? "Подготовка резервной копии прервана. Повторите попытку."
        : error.message);
    } finally {
      setDataBusy(false);
    }
  };
  const performUploadAdminFile = async (kind, file) => {
    setDataBusy(true);
    options.restoreFlow.startUpload();
    try {
      const result = await uploadAdminBackup(kind, file);
      setRestore({ id: result.restore_id, status: "pending" });
      options.restoreFlow.beginRestore(result);
    } catch (error) {
      options.restoreFlow.uploadFailed();
      options.setError(error.message);
    } finally {
      setDataBusy(false);
    }
  };
  const performCleanupOldDialogues = async (days) => {
    setDataBusy(true);
    try {
      const result = await cleanupAdminDialogues(options.request, days);
      options.notify(
        "Очистка завершена: удалено " +
          (result.deleted_messages + result.deleted_personal_messages) +
          " сообщений и " + result.deleted_media_files + " вложений. " +
          "Участники и назначения сохранены.",
      );
      await loadDataStats();
      await options.refresh();
    } catch (error) {
      options.setError(error.message);
    } finally {
      setDataBusy(false);
    }
  };

  // Нативный <dialog> подтверждает опасные действия.
  // Файл загружается только после подтверждения.
  const uploadAdminFile = (kind, file) => {
    if (file)
      setPendingConfirmation({
        type: "restore",
        kind,
        file,
      });
  };
  const cleanupOldDialogues = () => {
    setPendingConfirmation({
      type: "cleanup",
      days: Number(retentionDays()),
    });
  };
  const confirmPendingAction = async () => {
    const current = pendingConfirmation();
    if (!current || dataBusy()) return;
    setPendingConfirmation(null);
    if (current.type === "restore") await performUploadAdminFile(current.kind, current.file);
    else await performCleanupOldDialogues(current.days);
  };
  return {
    get dataStats() {
      return dataStats();
    },
    get statsError() {
      return statsError();
    },
    get statsLoading() {
      return statsLoading();
    },
    loginForStats,
    get restore() {
      const current = options.restoreFlow.current;
      if (current?.id) {
        return {
          id: current.id,
          status: ["completed", "failed"].includes(current.phase) ? current.phase : "pending",
        };
      }
      return restore();
    },
    get dataBusy() {
      return dataBusy() || options.restoreFlow.isBlocking;
    },
    get retentionDays() {
      return retentionDays();
    },
    setRetentionDays,
    loadDataStats,
    downloadAdminFile,
    uploadAdminFile,
    cleanupOldDialogues,
    get pendingConfirmation() {
      return pendingConfirmation();
    },
    setPendingConfirmation,
    confirmPendingAction,
  };
}
