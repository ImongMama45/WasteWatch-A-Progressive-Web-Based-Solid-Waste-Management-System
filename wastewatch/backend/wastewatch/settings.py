"""
WasteWatch Django Settings
--------------------------
Core configuration for the WasteWatch waste management system.
"""

from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

import os
from dotenv import load_dotenv

from sms.config import parse_allowlist, parse_sandbox_only, parse_sms_enabled

# Load environment variables from .env file
load_dotenv(BASE_DIR / '.env')

SECRET_KEY = os.environ.get('SECRET_KEY')
if not SECRET_KEY:
    raise ValueError("The SECRET_KEY environment variable is not set. Add it to your Render Environment settings.")

def _parse_debug_env(val):
    if val is None:
        return False
    return str(val).strip().lower() in ('true', '1', 't', 'yes')

DEBUG = _parse_debug_env(os.environ.get('DEBUG'))

ALLOWED_HOSTS = [
    'localhost',
    '127.0.0.1',
    '.ngrok-free.app',
    '.ngrok-free.dev',
    '.onrender.com',
]

if os.environ.get('RENDER_EXTERNAL_HOSTNAME'):
    ALLOWED_HOSTS.append(os.environ.get('RENDER_EXTERNAL_HOSTNAME'))

if DEBUG:
    ALLOWED_HOSTS.append('*')

# ---------------------------------------------------------------------------
# Application definition
# ---------------------------------------------------------------------------
INSTALLED_APPS = [
    # Before django.contrib.auth so its createsuperuser command takes precedence.
    'accounts',             # Custom user model + auth

    'django.contrib.admin',
    'django.contrib.auth',
    'django.contrib.contenttypes',
    'django.contrib.sessions',
    'django.contrib.messages',
    'django.contrib.staticfiles',

    # Third-party
    'rest_framework',          # Django REST framework
    'django_filters',          # Filtering support
    'corsheaders',          # Allow React frontend to talk to Django

    # WasteWatch apps
    'watcher',              # Report submission, collection confirmation
    'driver',               # Driver management features
    'dumpsite',             # Dumpsite operations
    'news',                 # News and announcements
    'analytics',            # Performance metrics and trends
    'cloudinary',           # Cloudinary integration
    'notifications',
    'community',
    'forecasting',
    'events',
    'calendar_service.apps.CalendarServiceConfig',
]
MIDDLEWARE = [
    'corsheaders.middleware.CorsMiddleware',   # Must be first
    'django.middleware.security.SecurityMiddleware',
    'whitenoise.middleware.WhiteNoiseMiddleware',
    'django.contrib.sessions.middleware.SessionMiddleware',
    'django.middleware.common.CommonMiddleware',
    'accounts.middleware.DisableApiCsrfMiddleware',  # Exempt /api/* from CSRF (cross-domain)
    'django.middleware.csrf.CsrfViewMiddleware',
    'django.contrib.auth.middleware.AuthenticationMiddleware',
    'accounts.middleware.UpdateLastActivityMiddleware',
    'django.contrib.messages.middleware.MessageMiddleware',
    'django.middleware.clickjacking.XFrameOptionsMiddleware',
]

# ---------------------------------------------------------------------------
# Cloudinary Configuration
# ---------------------------------------------------------------------------
import os
import cloudinary

CLOUDINARY_STORAGE = {
    'CLOUD_NAME': os.environ.get('CLOUDINARY_CLOUD_NAME', ''),
    'API_KEY': os.environ.get('CLOUDINARY_API_KEY', ''),
    'API_SECRET': os.environ.get('CLOUDINARY_API_SECRET', ''),
}

cloudinary.config(
    cloud_name = CLOUDINARY_STORAGE['CLOUD_NAME'],
    api_key    = CLOUDINARY_STORAGE['API_KEY'],
    api_secret = CLOUDINARY_STORAGE['API_SECRET'],
    secure     = True
)

# Cloudinary integration is now handled natively via CloudinaryField in models.
ROOT_URLCONF = 'wastewatch.urls'

TEMPLATES = [
    {
        'BACKEND': 'django.template.backends.django.DjangoTemplates',
        'DIRS': [BASE_DIR / 'templates'],
        'APP_DIRS': True,
        'OPTIONS': {
            'context_processors': [
                'django.template.context_processors.debug',
                'django.template.context_processors.request',
                'django.contrib.auth.context_processors.auth',
                'django.contrib.messages.context_processors.messages',
            ],
        },
    },
]

WSGI_APPLICATION = 'wastewatch.wsgi.application'

# ---------------------------------------------------------------------------
# Database — PostgreSQL (Configured via DATABASE_URL)
# ---------------------------------------------------------------------------
import dj_database_url

DATABASES = {
    'default': {
        'ENGINE': 'django.db.backends.sqlite3',
        'NAME': BASE_DIR / 'db.sqlite3',
    }
}

if os.environ.get('DATABASE_URL'):
    DATABASES['default'] = dj_database_url.config(
        default=os.environ.get('DATABASE_URL'),
        conn_max_age=600,
        conn_health_checks=True,
    )


# ---------------------------------------------------------------------------
# Custom User Model — tells Django to use our accounts.User instead of default
# ---------------------------------------------------------------------------
AUTH_USER_MODEL = 'accounts.User'

# ---------------------------------------------------------------------------
#                           Password validation
# ---------------------------------------------------------------------------
AUTH_PASSWORD_VALIDATORS = [
    {'NAME': 'django.contrib.auth.password_validation.UserAttributeSimilarityValidator'},
    {'NAME': 'django.contrib.auth.password_validation.MinimumLengthValidator'},
    {'NAME': 'django.contrib.auth.password_validation.CommonPasswordValidator'},
    {'NAME': 'django.contrib.auth.password_validation.NumericPasswordValidator'},
]
# ---------------------------------------------------------------------------
#                           Internationalization
# ---------------------------------------------------------------------------
LANGUAGE_CODE = 'en-us'
TIME_ZONE = 'Asia/Manila'
USE_I18N = True
USE_TZ = True

# ---------------------------------------------------------------------------
#                           Static & Media files
# ---------------------------------------------------------------------------
STATIC_URL = '/static/'
STATIC_ROOT = BASE_DIR / 'staticfiles'

MEDIA_URL = '/media/'
MEDIA_ROOT = BASE_DIR / 'media'   # Where uploaded report images are saved

# ---------------------------------------------------------------------------
# Default primary key
# ---------------------------------------------------------------------------
DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'

# ---------------------------------------------------------------------------
# Dynamic LAN IP detection for mobile/network testing
# ---------------------------------------------------------------------------
import socket
def get_lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80)) # Connect to an external IP to find local IP route
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return None

lan_ip = get_lan_ip()

# ---------------------------------------------------------------------------
# CORS — allow React Vite dev server to call Django API
# ---------------------------------------------------------------------------

AUTHENTICATION_BACKENDS = [
    'accounts.backends.EmailBackend',
]

SESSION_COOKIE_SAMESITE = 'None' if not DEBUG else 'Lax'
SESSION_COOKIE_SECURE = not DEBUG
SESSION_COOKIE_HTTPONLY = True

CSRF_COOKIE_SAMESITE    = 'None' if not DEBUG else 'Lax'
CSRF_COOKIE_SECURE      = not DEBUG
CSRF_COOKIE_HTTPONLY    = False

CORS_ALLOWED_ORIGINS = [
    'http://localhost:3000',   # Vite default dev port
    'http://127.0.0.1:3000',
    'https://localhost:3000',
    'https://127.0.0.1:3000',
]

if os.environ.get('VERCEL_FRONTEND_URL'):
    CORS_ALLOWED_ORIGINS.append(os.environ.get('VERCEL_FRONTEND_URL'))

CORS_ALLOWED_ORIGIN_REGEXES = [
    r"^https://.*\.ngrok-free\.app$",
    r"^https://.*\.ngrok-free\.dev$",
    r"^https://.*\.vercel\.app$",
]
if lan_ip:
    CORS_ALLOWED_ORIGINS.append(f'http://{lan_ip}:3000')
    CORS_ALLOWED_ORIGINS.append(f'https://{lan_ip}:3000')

CORS_ALLOW_CREDENTIALS = True   # Needed for session-based auth

from corsheaders.defaults import default_headers
CORS_ALLOW_HEADERS = list(default_headers) + [
    'ngrok-skip-browser-warning',
]

CSRF_TRUSTED_ORIGINS = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'https://localhost:3000',
    'https://127.0.0.1:3000',

    'https://*.ngrok-free.app',
    'https://*.ngrok-free.dev',
    'https://*.vercel.app',
    'https://waste-watch-a-progressive-web-based.vercel.app',
]
if os.environ.get('VERCEL_FRONTEND_URL'):
    CSRF_TRUSTED_ORIGINS.append(os.environ.get('VERCEL_FRONTEND_URL'))

if lan_ip:
    CSRF_TRUSTED_ORIGINS.append(f'http://{lan_ip}:3000')
    CSRF_TRUSTED_ORIGINS.append(f'https://{lan_ip}:3000')

# ---------------------------------------------------------------------------
# Session config
# ---------------------------------------------------------------------------
# No LOGIN_URL / REDIRECT settings — the backend is API-only.
# All auth is handled by the React frontend via /api/auth/login/ etc.
# Unauthenticated API requests return HTTP 401 JSON, not a redirect.

# ---------------------------------------------------------------------------
# REST Framework Configuration
# ---------------------------------------------------------------------------
REST_FRAMEWORK = {
    'DEFAULT_FILTER_BACKENDS': (
        'django_filters.rest_framework.DjangoFilterBackend',
    ),
    'DEFAULT_AUTHENTICATION_CLASSES': [
        'rest_framework.authentication.SessionAuthentication',
    ],
    'DEFAULT_THROTTLE_RATES': {
        'anon': '5/minute',
        'user': '30/minute',
        'report_submission': '3/minute',
        'tracker': '30/minute',
    }
}

# ---------------------------------------------------------------------------
#                           App-Specific Settings
# ---------------------------------------------------------------------------
SHIFT_STALE_HOURS = 6

# ---------------------------------------------------------------------------
#                           Forecasting Engine Settings
# ---------------------------------------------------------------------------
# When False (default), production analytics serves the verified weekday-adjusted
# seasonal baseline heuristic. Ridge Regression runs in shadow/offline evaluation mode.
FORECAST_ML_ENABLED = False

# ---------------------------------------------------------------------------
#                           Email & Auth Verification Settings
# ---------------------------------------------------------------------------
FRONTEND_URL = os.environ.get('FRONTEND_URL') or os.environ.get('VERCEL_FRONTEND_URL') or 'http://localhost:3000'

# Defaults to console backend in development if no SMTP host is configured
if os.environ.get('EMAIL_HOST'):
    EMAIL_BACKEND = os.environ.get('EMAIL_BACKEND', 'django.core.mail.backends.smtp.EmailBackend')
else:
    EMAIL_BACKEND = os.environ.get('EMAIL_BACKEND', 'django.core.mail.backends.console.EmailBackend')

EMAIL_HOST          = os.environ.get('EMAIL_HOST', '')
EMAIL_PORT          = int(os.environ.get('EMAIL_PORT', 587))
EMAIL_HOST_USER     = os.environ.get('EMAIL_HOST_USER', '')
EMAIL_HOST_PASSWORD = os.environ.get('EMAIL_HOST_PASSWORD', '')
# Automatic TLS/SSL detection based on standard ports
if EMAIL_PORT == 465:
    EMAIL_USE_SSL = True
    EMAIL_USE_TLS = False
else:
    EMAIL_USE_TLS = os.environ.get('EMAIL_USE_TLS', 'True').lower() in ('true', '1', 'yes')
    EMAIL_USE_SSL = False
# Fallback from-address: Gmail SMTP requires From address to match the authenticated user
configured_from = os.environ.get('DEFAULT_FROM_EMAIL')
if configured_from and 'noreply@wastewatch.lucena.gov.ph' not in configured_from:
    DEFAULT_FROM_EMAIL = configured_from
elif EMAIL_HOST_USER:
    DEFAULT_FROM_EMAIL = f"WasteWatch Lucena <{EMAIL_HOST_USER}>"
else:
    DEFAULT_FROM_EMAIL = 'WasteWatch Lucena <noreply@wastewatch.lucena.gov.ph>'

EMAIL_TIMEOUT = 10  # Seconds before SMTP timeout

PASSWORD_RESET_TIMEOUT = 3600  # 1 hour

# ---------------------------------------------------------------------------
# Sanitation Team Architecture Feature Flag
# ---------------------------------------------------------------------------
ENABLE_SANITATION_TEAMS = os.environ.get('ENABLE_SANITATION_TEAMS', 'True').lower() in ('true', '1', 'yes')

# ---------------------------------------------------------------------------
# SMS (Stage 1 foundation: no gateway client can transmit)
# ---------------------------------------------------------------------------
SMS_ENABLED = parse_sms_enabled(os.environ.get('SMS_ENABLED'))
SMS_SANDBOX_ALLOWLIST_ONLY = parse_sandbox_only(os.environ.get('SMS_SANDBOX_ALLOWLIST_ONLY'))
SMS_SANDBOX_ALLOWLIST = parse_allowlist(os.environ.get('SMS_SANDBOX_ALLOWLIST'))
