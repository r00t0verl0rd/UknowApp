import { IconActivity as Activity, IconLayers as Layers, IconMessageCircle as MessageCircle, IconUsers as Users, IconInfo as Info, IconClock3 as Clock, IconBell as Bell, IconBellOff as BellOff } from "../shared/components/Icons.jsx";
import { lazy } from "solid-js";

// Загружаем кабинет только для роли пользователя.
const AdminWorkspace = lazy(() => import("./AdminWorkspace.jsx"));
const TeacherWorkspace = lazy(() => import("./TeacherWorkspace.jsx"));
const StudentWorkspace = lazy(() => import("./StudentWorkspace.jsx"));

// Новые роли добавляются здесь вместе с серверными проверками доступа.
export const workspaceRegistry = Object.freeze({
  admin: {
    Component: AdminWorkspace,
    pages: ["graph", "schedule", "chats", "users", "boards", "additional", "settings"],
    navigation: [{
      page: "graph",
      label: "Структура",
      icon: Activity
    }, {
      page: "schedule",
      label: "Расписание",
      icon: Clock
    }, {
      page: "chats",
      label: "Диалоги",
      icon: MessageCircle
    }, {
      page: "users",
      label: "Пользователи",
      icon: Users
    }, {
      page: "boards",
      label: "Доски",
      icon: Layers
    }, {
      page: "additional",
      label: "Дополнительно",
      icon: Info
    }]
  },
  teacher: {
    Component: TeacherWorkspace,
    pages: ["graph", "schedule", "chats", "boards", "settings"],
    navigation: [{
      page: "graph",
      label: "Структура",
      icon: Activity
    }, {
      page: "schedule",
      label: "Расписание",
      icon: Clock
    }, {
      page: "chats",
      label: "Диалоги",
      icon: MessageCircle
    }, { page: "boards", label: "Доски", icon: Layers }]
  },
  student: {
    Component: StudentWorkspace,
    pages: ["schedule", "chats", "boards", "settings"],
    navigation: [{
      page: "schedule",
      label: "Расписание",
      icon: Clock
    }, {
      page: "chats",
      label: "Диалоги",
      icon: MessageCircle
    }, { page: "boards", label: "Доски", icon: Layers }]
  }
});
export const workspaceIcons = Object.freeze({
  PushOn: Bell,
  PushOff: BellOff
});

const pagePermission = Object.freeze({
  graph: "structure.view", schedule: "school.manage", chats: "dialogs.own", users: "users.manage",
  boards: "boards.view", additional: "school.manage",
});

export function workspaceFor(profile) {
  if (!profile || !Object.hasOwn(workspaceRegistry, profile.role) || !Array.isArray(profile.permissions)) return null;
  const config = workspaceRegistry[profile.role];
  const navigation = config.navigation.filter(({ page }) => profile.permissions.includes(
    page === "schedule" && profile.role !== "admin" ? "dialogs.own" : pagePermission[page],
  ));
  return navigation.length ? { ...config, navigation, pages: [...navigation.map(({ page }) => page), "settings"] } : null;
}
