import unittest
from trip_matching import matched_cargo, newest_first


def auto(client="Петро", date="2026-11-20T09:00:00Z", dest="Авалон", **fields):
    return {"Клиент":client,"Плановая дата прибытия":date,
            "Место прибытия":dest,"Исполнитель":"Олюс",**fields}


def cargo(client="Петро", date="2026-11-20T09:00:00Z", dest="Авалон"):
    return {"Клиент":client,"Планируемая дата доставки на склад":date,
            "Место доставки на склад":dest,"Номер пломбы":"OLD"}


class TripMatching(unittest.TestCase):
    def test_exact_operation_matches(self):
        a,c=auto(),cargo()
        self.assertIs(matched_cargo(a,[c],[a]),c)

    def test_another_client_never_inherits_petro(self):
        a=auto(client="Филип Моррис")
        self.assertIsNone(matched_cargo(a,[cargo()],[a]))

    def test_another_date_or_destination_never_reuses_cargo(self):
        for a in [auto(date="2026-10-16T09:00:00Z"),auto(dest="Янино")]:
            self.assertIsNone(matched_cargo(a,[cargo()],[a]))

    def test_ambiguity_is_not_resolved_by_row_order(self):
        a,c=auto(),cargo()
        self.assertIsNone(matched_cargo(a,[c,dict(c)],[a]))
        self.assertIsNone(matched_cargo(a,[c],[a,dict(a)]))

    def test_missing_evidence_and_different_carrier_do_not_match(self):
        for c in [cargo(client=""),cargo(date=""),cargo(dest=""),{**cargo(),"Перевозчик":"НБИ"}]:
            self.assertIsNone(matched_cargo(auto(),[c],[auto()]))

    def test_dates_are_compared_in_moscow(self):
        a=auto(date="2026-11-19T22:00:00Z")
        self.assertIsNotNone(matched_cargo(a,[cargo(date="2026-11-20T10:00:00+03:00")],[a]))

    def test_newest_vehicle_submission_first_missing_dates_last(self):
        rows=[{"Номер записи":"old","Плановая дата отправления":"2026-10-16T09:00:00Z"},
              {"Номер записи":"missing","Плановая дата отправления":""},
              {"Номер записи":"latest","Плановая дата отправления":"2026-12-02T09:00:00Z"},
              {"Номер записи":"middle","Плановая дата отправления":"2026-11-20T09:00:00Z"}]
        self.assertEqual([r["Номер записи"] for r in newest_first(rows)],["latest","middle","old","missing"])


if __name__ == "__main__":
    unittest.main()
