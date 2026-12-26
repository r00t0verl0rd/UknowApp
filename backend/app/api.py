"""Общие HTTP-маршруты модулей."""

from fastapi import APIRouter

from .modules.administration.routes import router as administration_router
from .modules.panel.routes import router as panel_router
from .modules.notifications.preferences import router as push_preferences_router
from .modules.schedule import router as schedule_router
from .modules.system.routes import router as system_router
from .modules.view_preferences import router as view_preferences_router

# Собираем маршруты модулей в единый API.
router = APIRouter()
router.include_router(view_preferences_router)
router.include_router(push_preferences_router)
router.include_router(system_router)
router.include_router(administration_router)
router.include_router(panel_router)
router.include_router(schedule_router)
