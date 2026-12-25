import unittest
import xml.etree.ElementTree as ET
from address_xml import append_gar
from xml_generator import TAGLEX, _set_loading_shipper, address_attributes
from data_sources import Catalogs
from xml_generator import Generator
from pathlib import Path
from datetime import date


class LoadingRequisites(unittest.TestCase):
    def test_caiu8354390_loading_owner_legal_address(self):
        catalogs = Catalogs()
        point = {'Название': 'НЛК-Новороссийск', 'ИНН': '2315146487',
                 'Адрес': 'Краснодарский край, г. Новороссийск, с. Цемдолина, ул. Свободы'}
        catalogs.points = [point]
        company = {'Наименование': point['Название'], 'ИНН': point['ИНН'], 'КПП': '231501001',
                   'Фактический адрес': point['Адрес'],
                   'Юридический адрес': 'Краснодарский край, г. Новороссийск, мкр. Городок Прохоровка, ул. Каштановая, д. 17, помещ. 8'}
        catalogs.companies = [company]
        generator = Generator(Path(__file__).parent / 'resources', catalogs)
        def context():
            return generator.context({'_container': 'CAIU8354390', 'Место отправления': point['Название']},
                                     date(2026, 12, 25), 'Иванов Иван Иванович', None)
        root = ET.fromstring(generator.etrn(context())[1])
        self.assertEqual(root.find('.//ФАдресПогр/АдресРФ').get('Улица'), 'ул. Свободы')
        owner = root.find('.//РекВладИнф')
        self.assertEqual(owner.find('.//СвЮЛУч').get('КПП'), '231501001')
        address = owner.find('Адрес/АдрРФ')
        self.assertEqual(address.get('Улица'), 'мкр. Городок Прохоровка, ул. Каштановая')
        self.assertEqual(address.get('Дом'), '17')
        self.assertEqual(address.get('Кварт'), '8')
        del company['Юридический адрес']
        self.assertFalse(context()['loading_owner']['address'])

    def test_zanevsky_post_is_exact_tms_object_20468(self):
        catalogs = Catalogs()
        address = '188689, Россия, Ленинградская обл., г. Санкт-Петербург г.п. Янино-1, въезд Логистический, здание №5'
        target = {'Номер записи':20468,'Название':'ООО Логистический парк Янино ИНН 7813173683',
                  'ИНН':'7813173683','Адрес на русском языке':address}
        station = {'Номер записи':1825,'Название':'Заневский Пост','Адрес':''}
        catalogs.points = [station,target,{'Номер записи':9153,'Название':'Янинский таможенный пост','Адрес':'Другой адрес'}]
        self.assertIs(catalogs.point('Заневский Пост'),target)
        self.assertIs(catalogs.point('(RU) Заневский Пост'),target)
        self.assertEqual(catalogs.point('Янинский таможенный пост')['Номер записи'],9153)
        generator = Generator(Path(__file__).parent / 'resources',catalogs)
        ctx = generator.context({'_container':'SUDU6853859','Место отправления':'Заневский Пост'},date(2026,12,14),'Иванов Иван Иванович',None)
        self.assertEqual(ctx['loading'],'Российская Федерация, Ленинградская область, Всеволожский р-н, гп. Янино-1')
        self.assertTrue(ctx['loading_free_form'])
        _, content = generator.etrn(ctx)
        loading_address = ET.fromstring(content).find('.//СвПогруз/ФАдресПогр')
        self.assertIsNone(loading_address.find('АдресРФ'))
        self.assertIsNone(loading_address.find('АдрФИАС'))
        self.assertEqual(loading_address.find('АдрИнф').get('АдрТекст'),ctx['loading'])
        self.assertEqual(loading_address.find('АдрИнф').get('КодСтр'),'643')
        self.assertEqual(ctx['loading_owner']['address'],address)
        self.assertEqual(ctx['loading_owner']['inn'],'7813173683')
        self.assertTrue(ctx['loading_point_found'])
        attrs = address_attributes(address)
        self.assertEqual(attrs['Улица'],'въезд Логистический')
        self.assertEqual(attrs['Дом'],'5')
        self.assertEqual(attrs['КодРегион'],'47')
        self.assertEqual(attrs['НаселПункт'],'г.п. Янино-1')
        catalogs.points=[station]
        self.assertIsNone(catalogs.point('Заневский Пост'))

    def test_yanino_street_and_territory_are_separate(self):
        gar = {'FiasId':'test','RegionCode':'47',
               'Street':{'Abbreviation':'ул.', 'Name':'Въезд Логистический, тер. Логистический Парк Янино'}}
        wrapper = ET.Element('Адрес')
        append_gar(wrapper, gar)
        self.assertEqual(wrapper.find('.//ЭлУлДорСети').get('Наим'), 'Въезд Логистический')
        self.assertEqual(wrapper.find('.//ЭлПланСтруктур').get('Наим'), 'Логистический Парк Янино')
        self.assertIn(', тер.', gar['Street']['Name'])

    def test_unrepresentable_street_fails_before_sending(self):
        with self.assertRaisesRegex(ValueError, '50 символов'):
            append_gar(ET.Element('Адрес'), {'FiasId':'test','RegionCode':'47',
                       'Street':{'Abbreviation':'ул.','Name':'Длинная улица '*10}})

    def test_plain_yanino_address_has_short_street(self):
        attrs = address_attributes('188689, Ленинградская область, д. Янино-1, ул. Въезд Логистический, тер. Логистический Парк Янино, д. 1')
        self.assertEqual(attrs['Улица'], 'ул. Въезд Логистический')
        self.assertLessEqual(len(attrs['Улица']), 50)

    def test_loading_reference_is_explicit_and_never_stale(self):
        node = ET.fromstring('<СвПогруз><СвЛицПогрГр СовпГОП="1"><РабЛицПогрГр/><ИдентРекГО><ИННЮЛ>0000000000</ИННЮЛ></ИдентРекГО></СвЛицПогрГр></СвПогруз>')
        _set_loading_shipper(node, TAGLEX)
        self.assertEqual(node.find('.//ИдентРекГО/ИННЮЛ').text, TAGLEX['inn'])
        _set_loading_shipper(node, {'name':'ИП перевозчик','inn':'123456789012'})
        self.assertIsNone(node.find('.//ИдентРекГО/ИННЮЛ'))
        self.assertEqual(node.find('.//ИдентРекГО/ИННФЛ').text, '123456789012')

    def test_missing_shipper_requisites_are_not_exported(self):
        node=ET.fromstring('<СвПогруз><СвЛицПогрГр/></СвПогруз>')
        with self.assertRaisesRegex(ValueError, 'название и ИНН'):
            _set_loading_shipper(node, {'name':'', 'inn':''})


if __name__ == '__main__':
    unittest.main()
