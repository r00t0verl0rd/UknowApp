"""Общие HTTP-маршруты модулей."""

from fastapi import APIRouter

from .modules.administration.routes import router as administration_router
from .modules.panel.routes import router as panel_router
from .modules.scheduling.routes import router as scheduling_router
from .modules.system.routes import router as system_router

# Собираем маршруты модулей в единый API.
router = APIRouter()
router.include_router(system_router)
router.include_router(administration_router)
router.include_router(panel_router)
router.include_router(scheduling_router)
