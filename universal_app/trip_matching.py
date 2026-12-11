"""Conservative links between cargo rows and individual TTN/CMR operations."""
from datetime import datetime, timedelta, timezone
import re

from data_sources import clean, normalize_name, value

MOSCOW = timezone(timedelta(hours=3))


def timestamp(raw):
    text = clean(raw)
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        parsed = None
        for fmt in ("%d.%m.%Y %H:%M", "%d.%m.%Y %H:%M:%S", "%d.%m.%Y"):
            try:
                parsed = datetime.strptime(text, fmt)
                break
            except ValueError:
                pass
        if parsed is None:
            return None
    return (parsed if parsed.tzinfo else parsed.replace(tzinfo=MOSCOW)).timestamp()


def day(raw):
    stamp = timestamp(raw)
    return datetime.fromtimestamp(stamp, MOSCOW).date() if stamp is not None else None


def newest_first(rows):
    # Missing dates last. Row creation date is not a vehicle arrival date.
    return sorted(rows, key=lambda row: (
        timestamp(value(row, "Плановая дата отправления")) is not None,
        timestamp(value(row, "Плановая дата отправления")) or 0,
        clean(row.get("Номер записи")),
    ), reverse=True)


def destination(row, cargo=False):
    fields = ("Место доставки на склад", "Место доставки груза (Маршрут заказа)",
              "Место доставки груза (Маршрут)", "Место прибытия") if cargo else (
              "Место доставки груза (Маршрут)", "Место прибытия")
    label = value(row, *fields)
    if not clean(label):
        parts = re.split(r"\s*(?:->|→|—>)\s*", clean(value(row, "Маршрут", "Маршрут груза")))
        label = parts[-1] if len(parts) > 1 else ""
    return normalize_name(re.sub(r"^\s*\([A-ZА-Я]{2}\)\s*", "", clean(label)))


def matches(cargo, auto):
    client = normalize_name(value(auto, "Клиент", "Заказчик"))
    if not client or client != normalize_name(value(cargo, "Клиент", "Заказчик")):
        return False
    carrier = normalize_name(value(auto, "Исполнитель", "Перевозчик"))
    cargo_carrier = normalize_name(value(cargo, "Перевозчик", "Исполнитель"))
    if carrier and cargo_carrier and carrier != cargo_carrier:
        return False
    arrival = day(value(auto, "Плановая дата прибытия"))
    cargo_arrival = day(value(cargo, "Планируемая дата доставки на склад", "Плановая дата прибытия"))
    return bool(arrival and arrival == cargo_arrival and destination(auto)
                and destination(auto) == destination(cargo, cargo=True))


def matched_cargo(auto, cargos, autos):
    candidates = [row for row in cargos if matches(row, auto)]
    if len(candidates) != 1:
        return None
    # A cargo row that could refer to two TTNs is not proof of either link.
    if sum(matches(candidates[0], row) for row in autos) != 1:
        return None
    return candidates[0]
