export function createUser(request, payload) { return request("/api/admin/users", { method: "POST", body: JSON.stringify(payload) }); }

export function updateUser(request, userId, payload) { return request("/api/admin/users/" + userId, { method: "PATCH", body: JSON.stringify(payload) }); }

export function deleteUser(request, userId) { return request("/api/admin/users/" + userId + "?permanent=true&purge_history=true", { method: "DELETE" }); }

export function listArchivedUsers(request) { return request("/api/admin/users?archived=true"); }

export function archiveUser(request, userId) { return request("/api/admin/users/" + userId + "/archive", { method: "POST" }); }

export function restoreUser(request, userId) { return request("/api/admin/users/" + userId + "/restore", { method: "POST" }); }

export function issuePanelAccessCode(request, userId) { return request("/api/admin/users/" + userId + "/access-code", { method: "POST" }); }

export function createAssignment(request, teacherId, studentId) { return request("/api/admin/assignments", { method: "POST", body: JSON.stringify({ teacher_id: Number(teacherId), student_id: Number(studentId) }) }); }

export function disconnectUserTelegram(request, userId, platform = "telegram") { return request("/api/admin/users/" + userId + "/messengers/" + platform + "/disconnect", { method: "POST" }); }

export function resetUserTelegramTopic(request, userId) { return request("/api/admin/users/" + userId + "/messengers/telegram/reset-topic", { method: "POST" }); }

export function telegramId(user) { return user.messenger_accounts?.find(account => account.platform === "telegram")?.external_user_id ?? user.telegram_id ?? null; }

export function createUserConnectionCode(request, userId) { return request("/api/admin/users/" + userId + "/connection-code", { method: "POST" }); }

export function unassignStudent(request, studentId) { return request("/api/admin/assignments/" + studentId, { method: "DELETE" }); }

export function maxId(user) { return user.messenger_accounts?.find(account => account.platform === "max")?.external_user_id ?? null; }
