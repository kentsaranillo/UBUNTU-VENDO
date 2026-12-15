"""Pure billing calendar and bridge encoding; no framework or account writes."""
import calendar
import hashlib
import hmac
import json
import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def uuid_value(value):
    parsed = uuid.UUID(str(value))
    if str(parsed) != str(value).lower():
        raise ValueError("A canonical UUID is required")
    return str(parsed)


def month_date(anchor, offset):
    month = anchor.year * 12 + anchor.month - 1 + offset
    year, index = divmod(month, 12)
    return date(year, index + 1, min(anchor.day, calendar.monthrange(year, index + 1)[1]))


def period(anchor, today):
    if today < anchor:
        return None
    offset = (today.year - anchor.year) * 12 + today.month - anchor.month
    if month_date(anchor, offset) > today:
        offset -= 1
    return month_date(anchor, offset), month_date(anchor, offset + 1)


def utc_deadline(day):
    # Billing dates are Manila dates. Midnight on an exclusive end date is UTC-8h.
    return (datetime.combine(day, datetime.min.time(), timezone(timedelta(hours=8)))
            .astimezone(timezone.utc).isoformat().replace("+00:00", "Z"))


def centavos(value):
    amount = Decimal(str(value)) * 100
    if amount != amount.to_integral_value():
        raise ValueError("PHP amount must have at most two decimals")
    return int(amount)


def signature(secret, raw, timestamp, nonce):
    message = "\n".join(("v1", "POST", "/api/erpnext-bridge/v1/request",
                         hashlib.sha256(raw).hexdigest(), str(timestamp), nonce))
    return hmac.new(secret.encode(), message.encode(), hashlib.sha256).hexdigest()
