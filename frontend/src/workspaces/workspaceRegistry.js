import { IconCalendar as Calendar, IconActivity as Activity, IconLayers as Layers, IconMessageCircle as MessageCircle, IconUsers as Users, IconInfo as Info, IconBell as Bell, IconBellOff as BellOff } from "../shared/components/Icons.jsx";
import { lazy } from "solid-js";

// Загружаем кабинет только для роли пользователя.
const AdminWorkspace = lazy(() => import("./AdminWorkspace.jsx"));
const TeacherWorkspace = lazy(() => import("./TeacherWorkspace.jsx"));
const StudentWorkspace = lazy(() => import("./StudentWorkspace.jsx"));

// Новые роли добавляются здесь вместе с серверными проверками доступа.
export const workspaceRegistry = Object.freeze({
  admin: {
    Component: AdminWorkspace,
    pages: ["graph", "chats", "schedule", "users", "boards", "additional"],
    navigation: [{
      page: "graph",
      label: "Структура",
      icon: Activity
    }, {
      page: "chats",
      label: "Диалоги",
      icon: MessageCircle
    }, { page: "schedule", label: "Расписание", icon: Calendar }, {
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
    pages: ["graph", "chats", "schedule", "boards"],
    navigation: [{
      page: "graph",
      label: "Структура",
      icon: Activity
    }, {
      page: "chats",
      label: "Диалоги",
      icon: MessageCircle
    }, { page: "schedule", label: "Расписание", icon: Calendar }, { page: "boards", label: "Доски", icon: Layers }]
  },
  student: {
    Component: StudentWorkspace,
    pages: ["chats", "schedule", "boards"],
    navigation: [{
      page: "chats",
      label: "Диалоги",
      icon: MessageCircle
    }, { page: "schedule", label: "Расписание", icon: Calendar }, { page: "boards", label: "Доски", icon: Layers }]
  }
});
export const workspaceIcons = Object.freeze({
  PushOn: Bell,
  PushOff: BellOff
});

const pagePermission = Object.freeze({
  graph: "structure.view", chats: "dialogs.own", users: "users.manage",
  schedule: "dialogs.own", boards: "boards.view", additional: "school.manage",
});

export function workspaceFor(profile) {
  if (!profile || !Object.hasOwn(workspaceRegistry, profile.role) || !Array.isArray(profile.permissions)) return null;
  const config = workspaceRegistry[profile.role];
  const navigation = config.navigation.filter(({ page }) => profile.permissions.includes(pagePermission[page]));
  return navigation.length ? { ...config, navigation, pages: navigation.map(({ page }) => page) } : null;
}
