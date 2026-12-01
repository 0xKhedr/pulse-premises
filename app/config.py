from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    DB_FILE: str = "smarthome.db"

    TTN_BASE_URL: str = "https://eu1.cloud.thethings.network"
    TTN_APP_ID: str = "smart-building-lora-2"
    # Optional application-scoped override. Otherwise use the shared backend key.
    TTN_API_KEY: str = ""
    TTN_AUTO_SETUP_ENABLED: bool = True
    # Reachable from TTN; Compose supplies its internal service address.
    TTN_WEBHOOK_BASE_URL: str = ""
    TTN_WEBHOOK_ID: str = "sbms"
    JOIN_EUI: str = "0000000000000000"
    LORAWAN_APP_KEY: str = ""
    LORAWAN_FREQUENCY_PLAN_ID: str = "EU_863_870_TTN"
    LORAWAN_VERSION: str = "MAC_V1_0_3"
    LORAWAN_PHY_VERSION: str = "PHY_V1_0_3_REV_A"
    TTN_WEBHOOK_SECRET: str = ""
    # Shared BLE advertisement authentication key, 32 bytes as 64 hex digits.
    BLE_RELAY_KEY: str = ""
    # The address the LoRaWAN cluster uses to identify its own Join, Network
    # and Application servers when a device is registered. On TTN's cloud this
    # is the same host the API is reached at, so leaving this blank derives it
    # from TTN_BASE_URL. A self-hosted stack reached through a different name
    # -- host.docker.internal from a container, say, while the stack calls
    # itself localhost -- rejects registration with
    # network_server_address_mismatch unless this names what the stack expects.
    TTN_CLUSTER_ADDRESS: str = ""
    # Shared user/organization backend key for gateway and application management.
    # Automatic setup also needs application creation and application settings rights.
    # Never install this backend key on gateway hardware.
    TTN_GATEWAY_MANAGEMENT_API_KEY: str = ""
    TTN_GATEWAY_OWNER_ID: str = "admin"
    TTN_GATEWAY_OWNER_TYPE: str = "users"
    TTN_GATEWAY_SERVER_ADDRESS: str = ""
    # Read-only journal written by the bundled stack wrapper. Empty disables collection.
    TTN_GATEWAY_ATTEMPT_LOG_DIR: str = ""
    GATEWAY_APPROVAL_MAX_CANDIDATES: int = 500

    THINGSBOARD_ENABLED: bool = True
    THINGSBOARD_URL: str = "http://localhost:8080"
    TB_USERNAME: str = "tenant@thingsboard.org"
    TB_PASSWORD: str = "tenant"

    ALERT_EMAIL_ENABLED: bool = False
    ALERT_EMAIL_FROM: str = ""
    ALERT_EMAIL_PASSWORD: str = ""
    ALERT_EMAIL_TO: str = ""
    SMTP_SERVER: str = "smtp.gmail.com"
    SMTP_PORT: int = 587

    ADMIN_EMAIL: str = "admin@system.local"
    ADMIN_PASSWORD: str = "admin"
    SESSION_TTL_SECONDS: int = 28800
    PASSWORD_PBKDF2_ITERATIONS: int = 200000
    COOKIE_SECURE: bool = False

    LOCAL_TEST_MODE: bool = False
    PREVIEW_MODE: bool = False
    CORS_ORIGINS: str = ""
    DEVICE_STALE_AFTER_SECONDS: int = 300
    DEVICE_OFFLINE_AFTER_SECONDS: int = 86400

    # Ceiling on devices sitting in the unplaced discovery inbox. Zero-touch
    # discovery creates a row per unknown DevEUI, so anyone able to reach the
    # webhook could otherwise grow the devices table without bound. Existing
    # devices are unaffected; only new discoveries are refused at the cap.
    MAX_UNPLACED_DISCOVERED_DEVICES: int = 500

    # --- Over-the-air enrollment ------------------------------------------
    # A node whose DevEUI the network has never seen cannot join, and cannot
    # therefore be discovered by the webhook. Enrollment closes that gap: the
    # app watches gateway traffic for join requests and queues verified devices
    # for individual portal approval. Only Accept registers an identity in TTN.
    #
    # Enabled by default, and an open window is deliberately not persisted -- a
    # restart closes it, so the system fails closed.
    AUTO_ENROLLMENT_ENABLED: bool = True
    # How long a window stays open once an administrator opens one.
    AUTO_ENROLLMENT_WINDOW_SECONDS: int = 600
    # New approval candidates allowed per discovery window. Repeat requests
    # update existing candidates without consuming additional quota.
    AUTO_ENROLLMENT_MAX_PER_WINDOW: int = 10
    # An accepted device without an uplink after this time needs installer attention.
    AUTO_ENROLLMENT_JOIN_WAIT_SECONDS: int = 900
    # Gateways whose traffic is watched. Empty means every gateway in the
    # gateways table.
    AUTO_ENROLLMENT_GATEWAY_IDS: str = ""
    # Legacy gateway key fallback when the shared backend key is unset.
    # Gateway discovery/monitoring use the shared key first. Include
    # RIGHT_GATEWAY_TRAFFIC_READ, RIGHT_GATEWAY_INFO and RIGHT_GATEWAY_STATUS_READ.
    AUTO_ENROLLMENT_GATEWAY_API_KEY: str = ""

    # A decoded uplink is self-describing, and the webhook already stores
    # every named value it carries. Learning registers a field the first
    # time it is seen so it also gets a label, display order and something
    # an alarm rule can point at -- which is what a profile adds over raw
    # storage. Learned fields are always optional and nullable, so no
    # existing device can be invalidated by one, and a profile stops
    # learning at the cap in app/services/profile_learning.py.
    PROFILE_FIELD_LEARNING_ENABLED: bool = True


settings = Settings()
