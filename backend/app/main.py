import asyncio
import logging
from contextlib import AsyncExitStack, asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.openapi.docs import get_redoc_html, get_swagger_ui_html
from fastapi.responses import JSONResponse
from sqlalchemy.exc import SQLAlchemyError

from .api import router
from .bots_gateway.gateway import BotsGateway
from .bots_gateway.gateway import router as bots_gateway_router
from .core.config import (
    ALLOWED_ORIGINS,
    SEED_DEMO_DATA,
)
from .core.database import Base, SessionLocal, engine
from .core.encoding import JSONUTF8Middleware
from .event_hub import reset_replay
from .migrations import initialize_database
from .migrations.runtime_split import initialize_runtime_storage
from .models import Assignment, Conversation, User
from .modules.administration.restore import (
    apply_pending_data_restore,
    finish_startup_restore,
)
from .modules.administration.views import router as admin_views_router
from .modules.dependencies import Admin
from .modules.notifications.service import run_push_queue
from .modules.notifications.vapid import reload_vapid_keys
from .modules.personal_chat.operations import retry_personal_media_cleanup
from .modules.schedule import expire_open_slots

logger = logging.getLogger(__name__)


def seed_demo_data() -> None:
    with SessionLocal() as db:
        if db.query(User).count():
            return
        teacher = User(full_name="Анна Смирнова", role="teacher")
        student = User(full_name="Илья Петров", role="student")
        db.add_all([teacher, student])
        db.flush()
        assignment = Assignment(teacher_id=teacher.id, student_id=student.id, active=True)
        db.add(assignment)
        db.flush()
        db.add(Conversation(assignment=assignment, teacher=teacher, student=student, status="active"))
        db.commit()


@asynccontextmanager
async def lifespan(app: FastAPI):
    restoring = await asyncio.to_thread(apply_pending_data_restore)
    async with AsyncExitStack() as stack:
        try:
            await stack.enter_async_context(_start_services(app, restoring))
        except Exception:
            if not restoring:
                raise
            logger.exception("Ошибка запуска после восстановления; возвращаем исходные данные")
            await asyncio.to_thread(finish_startup_restore, False)
            await stack.enter_async_context(_start_services(app, False))
        else:
            if restoring:
                await asyncio.to_thread(finish_startup_restore, True)
        yield


async def _retry_media_cleanup():
    while True:
        try:
            await asyncio.to_thread(retry_personal_media_cleanup)
        except (SQLAlchemyError, OSError):
            logger.exception("Personal media cleanup worker will retry")
        await asyncio.sleep(30)


async def _expire_schedule_slots():
    while True:
        try:
            await asyncio.to_thread(expire_open_slots)
        except (SQLAlchemyError, OSError):
            logger.exception("Schedule slot cleanup worker will retry")
        await asyncio.sleep(1)


def _initialize_core(restoring):
    reload_vapid_keys()
    initialize_database()
    if restoring:
        # Пересобираем проекции таблиц после миграций.
        with engine.connect() as connection:
            for table in Base.metadata.sorted_tables:
                connection.execute(table.select().limit(0)).close()
    if SEED_DEMO_DATA:
        seed_demo_data()

async def _monitor_runtime(app):
    while True:
        await asyncio.sleep(30)
        try:
            if app.state.runtime_status == "unavailable":
                await asyncio.to_thread(initialize_runtime_storage)
            else:
                await asyncio.to_thread(runtime_probe)
            app.state.runtime_status = "ok"
        except (SQLAlchemyError, OSError):
            app.state.runtime_status = "unavailable"


def runtime_probe():
    from sqlalchemy import text

    from app.core import runtime_database
    with runtime_database.engine.connect() as conn:
        conn.execute(text("SELECT 1 FROM transport_jobs LIMIT 1"))


@asynccontextmanager
async def _start_services(app: FastAPI, restoring: bool):
    await asyncio.to_thread(_initialize_core, restoring)
    reset_replay()
    try:
        await asyncio.to_thread(initialize_runtime_storage)
        app.state.runtime_status = "ok"
    except (SQLAlchemyError, OSError):
        app.state.runtime_status = "unavailable"
        logger.exception("Runtime DB unavailable; school data remains available")
    gateway = BotsGateway()
    app.state.bots_gateway = gateway
    cleanup_task = asyncio.create_task(_retry_media_cleanup())
    runtime_task = asyncio.create_task(_monitor_runtime(app))
    schedule_task = asyncio.create_task(_expire_schedule_slots())
    push_stop = asyncio.Event()
    push_task = asyncio.create_task(run_push_queue(push_stop))
    try:
        await gateway.start()
        yield
    finally:
        await gateway.close()
        cleanup_task.cancel()
        runtime_task.cancel()
        schedule_task.cancel()
        push_stop.set()
        await asyncio.gather(cleanup_task, runtime_task, schedule_task, push_task, return_exceptions=True)


app = FastAPI(
    title="UknowSchool API",
    description="Школьная система переписки: UknowSchool — источник истины, внешние мессенджеры — подключаемые каналы.",
    version="0.1.0",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)
app.add_middleware(JSONUTF8Middleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Skipped-Media-Count"],
)
app.include_router(router)
app.include_router(admin_views_router)

app.include_router(bots_gateway_router)


@app.get("/openapi.json", include_in_schema=False)
def private_openapi(_admin: Admin):
    return JSONResponse(app.openapi(), headers={"Cache-Control": "no-store"})


@app.get("/docs", include_in_schema=False)
def private_swagger(_admin: Admin):
    response = get_swagger_ui_html(
        openapi_url="/openapi.json",
        title=f"{app.title} - Swagger UI",
        swagger_favicon_url="/logo-main.svg",
    )
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/redoc", include_in_schema=False)
def private_redoc(_admin: Admin):
    response = get_redoc_html(
        openapi_url="/openapi.json",
        title=f"{app.title} - ReDoc",
        redoc_favicon_url="/logo-main.svg",
        with_google_fonts=False,
    )
    response.headers["Cache-Control"] = "no-store"
    return response
