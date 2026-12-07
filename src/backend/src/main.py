# Standard Libraries
import logging
from contextlib import asynccontextmanager

# Third-party Libraries
import uvicorn
from fastapi import FastAPI

# Local Libraries
from src.core import middlewares, exceptions
from src.config import settings, setup_logging, databases
from src.shared import mqtt_service, kafka_service, minio_service, backblaze_service
from src.modules.auth import auth
from src.modules.users import users
from src.modules.datasets import datasets
from src.modules.database_connections import database_connections
from src.modules.notifications import notifications
from src.modules.inference import inference
from src.modules.agent import agent, AgentBodyLimitMiddleware, shutdown_agent


# Activate Logging
if not logging.getLogger().handlers:
    setup_logging()


# Lifespan Context Manager
@asynccontextmanager
async def lifespan(app: FastAPI):
    # Initialize connection pool to MongoDB
    await databases.DatabaseManager.connection()
    app.state.db = databases.DatabaseManager.db

    await mqtt_service.connect()
    await kafka_service.connect()

    yield

    # Application shutdown process
    await shutdown_agent()
    await databases.DatabaseManager.close_connection()
    await mqtt_service.disconnect()
    await kafka_service.disconnect()
    await minio_service.close()
    await backblaze_service.close()


# Initialize Application
app = FastAPI(
    title=settings.PROJECT.NAME,
    version=settings.PROJECT.VERSION,
    lifespan=lifespan,
    description="Backend API for HAutoML project.",
)


# Body limit for agent routes only (/api/v1/agent/*). Added BEFORE setup_middlewares so CORS wraps it:
# its 413 still carries CORS headers and the browser can read the error.
app.add_middleware(AgentBodyLimitMiddleware)

# Cross-Origin Resource Sharing
middlewares.setup_middlewares(app=app)

# Enable error normalization
exceptions.setup_exception_handlers(app=app)

# APIs
app.include_router(auth, prefix="/api/v1")
app.include_router(users, prefix="/api/v1")
app.include_router(notifications, prefix="/api/v1")
app.include_router(datasets, prefix="/api/v1")
app.include_router(database_connections, prefix="/api/v1")
app.include_router(inference, prefix="/api/v1")
app.include_router(agent, prefix="/api/v1")


@app.get("/", tags=["Health Check"])
async def health_check():
    return {
        "project": settings.PROJECT.NAME,
        "version": settings.PROJECT.VERSION,
        "environment": settings.PROJECT.ENVIRONMENT,
        "status": "Running",
    }


if __name__ == "__main__":
    uvicorn.run(
        "src.main:app",
        host=settings.BACKEND.HOST,
        port=settings.BACKEND.PORT,
        reload=settings.PROJECT.ENVIRONMENT == "development",
        # Agent SSE streams (/api/v1/agent/events) are almost always open: stop waiting for them after 5 s so the
        # lifespan shutdown still runs inside Docker's default 10 s stop grace period (no SIGKILL).
        timeout_graceful_shutdown=5,
    )
