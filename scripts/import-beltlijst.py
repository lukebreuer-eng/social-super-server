#!/usr/bin/env python3
"""
Beltlijst: zet de collectie Prospects klaar in Directus en importeer de
belijst (MiCC 2015 + oud beheer Apply) uit Excel.

Waarom een eigen collectie en niet Leads: Leads worden per dag en per
campagne geteld (ads/dagcijfers, maestro, rapporten). 283 koude namen daarin
zouden die cijfers onbruikbaar maken. Pas als een prospect echt interesse
heeft, maakt het dashboard er een lead van (POST /api/beltlijst/:id/lead).

Gebruik:
  DIRECTUS_URL=https://social.ipaudio.nl DIRECTUS_TOKEN=... \
    python3 scripts/import-beltlijst.py "pad/naar/Belijst.xlsx"

Herhaalbaar: een rij die al bestaat (zelfde lijst + bedrijfsnaam) wordt niet
dubbel aangemaakt. Bij een bestaande rij worden alleen de bronvelden
bijgewerkt; wat een beller heeft ingevuld (status, telefoon, uitkomst,
notities, pogingen) blijft staan.
"""
import json
import os
import re
import sys
import urllib.request
import urllib.error

import openpyxl

URL = os.environ['DIRECTUS_URL'].rstrip('/')
TOKEN = os.environ['DIRECTUS_TOKEN']
BEDRIJF = 5  # IP Voice Group


def api(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(URL + path, data=data, method=method, headers={
        'Authorization': f'Bearer {TOKEN}', 'Content-Type': 'application/json',
    })
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            txt = r.read().decode()
            return json.loads(txt) if txt else {}
    except urllib.error.HTTPError as e:
        return {'_status': e.code, '_error': e.read().decode()}


# ---------- schema ----------

def veld(naam, soort, **extra):
    schema = {}
    meta = {'interface': 'input'}
    if soort == 'text':
        meta['interface'] = 'input-multiline'
    if soort == 'boolean':
        meta['interface'] = 'boolean'
        schema['default_value'] = False
    if soort == 'timestamp':
        meta['interface'] = 'datetime'
        meta['special'] = ['cast-timestamp']
    schema.update(extra.pop('schema', {}))
    meta.update(extra.pop('meta', {}))
    return {'field': naam, 'type': soort, 'schema': schema, 'meta': meta}


STATUSSEN = [
    ('nieuw', 'Nieuw'), ('nummer_gezocht', 'Nummer gezocht'), ('gebeld', 'Gebeld'),
    ('geen_gehoor', 'Geen gehoor'), ('terugbellen', 'Terugbellen'), ('interesse', 'Interesse'),
    ('geen_interesse', 'Geen interesse'), ('lead', 'Lead'), ('niet_benaderen', 'Niet benaderen'),
]

VELDEN = [
    {'field': 'id', 'type': 'integer', 'schema': {'is_primary_key': True, 'has_auto_increment': True},
     'meta': {'hidden': True, 'readonly': True, 'interface': 'input'}},
    veld('date_created', 'timestamp', meta={'special': ['date-created', 'cast-timestamp'], 'readonly': True}),
    veld('date_updated', 'timestamp', meta={'special': ['date-updated', 'cast-timestamp'], 'readonly': True}),
    veld('bedrijf', 'integer', schema={'default_value': BEDRIJF}),
    veld('lijst', 'string', meta={'interface': 'select-dropdown', 'options': {'choices': [
        {'text': 'MiCC 2015', 'value': 'micc-2015'}, {'text': 'Oud beheer Apply', 'value': 'apply-beheer'}]}}),
    veld('prio', 'string'),
    veld('bedrijfsnaam', 'string'),
    veld('plaats', 'string'),
    veld('sector', 'string'),
    veld('organisatie_nu', 'text'),
    veld('contact_1', 'text'),
    veld('contact_2', 'text'),
    veld('gebruikers_2015', 'integer'),
    veld('leverancier_2015', 'string'),
    veld('systeem_2015', 'text'),
    veld('micc_2015', 'boolean'),
    veld('signalen', 'text'),
    veld('zekerheid', 'string'),
    veld('bron', 'text'),
    veld('opmerking', 'text'),
    veld('ooit_ontevreden', 'boolean'),
    veld('interesse_cloud', 'boolean'),
    veld('geen_klant_meer', 'boolean'),
    veld('niet_benaderen', 'boolean', meta={'note': 'DO NOT CONTACT uit de bronlijst, of bestaande klant'}),
    veld('telefoon', 'string', meta={'note': 'Zoekt de beller zelf op'}),
    veld('heeft_nog_micc', 'string'),
    veld('beslisser', 'string', meta={'note': 'Wie gaat er nu over telefonie/KCC'}),
    veld('status', 'string', schema={'default_value': 'nieuw'}, meta={'interface': 'select-dropdown', 'options': {
        'choices': [{'text': t, 'value': v} for v, t in STATUSSEN]}}),
    veld('uitkomst', 'text'),
    veld('vervolg', 'text'),
    veld('terugbellen_op', 'timestamp'),
    veld('gebeld_op', 'timestamp'),
    veld('pogingen', 'integer', schema={'default_value': 0}),
    veld('toegewezen_aan', 'string'),
    veld('lead_id', 'integer'),
    veld('notities', 'text'),
    veld('bijgewerkt_door', 'string'),
]


def zorg_voor_collectie():
    r = api('GET', '/collections/Prospects')
    if 'data' in r:
        bestaand = {f['field'] for f in api('GET', '/fields/Prospects').get('data', [])}
        for v in VELDEN:
            if v['field'] not in bestaand:
                print('veld erbij:', v['field'], api('POST', '/fields/Prospects', v).get('_error', 'ok'))
        return
    r = api('POST', '/collections', {
        'collection': 'Prospects',
        'meta': {'icon': 'contact_phone', 'note': 'Beltlijst: koude prospects (niet in Leads tot er interesse is)',
                 'display_template': '{{bedrijfsnaam}} ({{prio}})'},
        'schema': {},
        'fields': VELDEN,
    })
    if '_error' in r:
        sys.exit('Collectie aanmaken mislukt: ' + r['_error'])
    print('Collectie Prospects aangemaakt')


# ---------- Excel ----------

def tekst(v):
    if v is None:
        return None
    s = str(v).strip()
    return s or None


def getal(v):
    if v is None or v == '':
        return None
    if isinstance(v, (int, float)):
        return int(v)
    m = re.search(r'\d+', str(v))
    return int(m.group()) if m else None


def ja(v):
    return str(v or '').strip().lower() in ('ja', 'yes', 'x', 'true', '1')


def sleutel(naam):
    return re.sub(r'\s+', ' ', (naam or '').strip().lower())


# Zelfde organisatie, andere schrijfwijze binnen het Apply-blad
ALIAS = {
    'blue sky group (bsg)': 'blue sky group',
    'nza': 'nederlandse zorgautoriteit (nza)',
}


def lees_micc(ws):
    rows = list(ws.iter_rows(values_only=True))
    h = [str(x).strip() if x else '' for x in rows[0]]
    i = {k: h.index(k) for k in h if k}
    uit = []
    for r in rows[1:]:
        naam = tekst(r[i['Bedrijf']])
        if not naam:
            continue
        g = lambda k: r[i[k]] if k in i else None  # noqa: E731
        uitkomst = tekst(g('Uitkomst'))
        dnc = ja(g('DO NOT CONTACT'))
        bestaande_klant = bool(uitkomst and 'niet benaderen' in uitkomst.lower())
        p = {
            'lijst': 'micc-2015', 'prio': tekst(g('Prio')), 'bedrijfsnaam': naam,
            'plaats': tekst(g('Plaats')), 'sector': tekst(g('Sector')),
            'leverancier_2015': tekst(g('Leverancier 2015')), 'systeem_2015': tekst(g('Systeem 2015')),
            'gebruikers_2015': getal(g('Gebruikers 2015')), 'micc_2015': True,
            'ooit_ontevreden': ja(g('Ooit ontevreden')), 'interesse_cloud': ja(g('Interesse cloud 14/15')),
            'geen_klant_meer': ja(g('Geen klant meer 14/15')),
            'niet_benaderen': dnc or bestaande_klant,
            'organisatie_nu': tekst(g('Organisatie nu (dec 2026)')),
            'contact_1': tekst(g('Contact 1 (openbare bron)')), 'contact_2': tekst(g('Contact 2')),
            'signalen': tekst(g('Signalen telefonie/KCC')), 'zekerheid': tekst(g('Zekerheid')),
            'heeft_nog_micc': tekst(g('Heeft nog MiCC?')), 'beslisser': tekst(g('Wie gaat erover nu')),
            'uitkomst': uitkomst, 'vervolg': tekst(g('Vervolg')),
        }
        gebeld = g('Datum gebeld')
        if gebeld:
            p['gebeld_op'] = gebeld.isoformat() if hasattr(gebeld, 'isoformat') else None
            p['_was_gebeld'] = True
        uit.append(p)
    return uit


def lees_apply(ws):
    """Het blad heeft twee blokken met elk een eigen kopregel."""
    rows = list(ws.iter_rows(values_only=True))
    uit, kop = {}, None
    for r in rows:
        cellen = [tekst(x) for x in r]
        if cellen and cellen[0] == 'Klant':
            kop = {c: n for n, c in enumerate(cellen) if c}
            continue
        if not kop or not cellen[0] or all(c is None for c in cellen[1:]):
            continue
        g = lambda k: r[kop[k]] if k in kop else None  # noqa: E731
        # De kolommen 8 t/m 11 (organisatie nu, contact, signalen, zekerheid)
        # staan in beide blokken op dezelfde plek, ook waar de kop ontbreekt.
        naam = cellen[0]
        p = {
            'lijst': 'apply-beheer', 'prio': None, 'bedrijfsnaam': naam,
            'plaats': tekst(g('Plaats')), 'leverancier_2015': tekst(g('Leverancier 2015')),
            'systeem_2015': tekst(g('Systeem 2015')), 'gebruikers_2015': getal(g('Gebruikers 2015')),
            'micc_2015': ja(g('MiCC 2015')),
            'bron': tekst(g('Bron')), 'opmerking': tekst(g('Opmerking')),
            'organisatie_nu': tekst(r[8]) if len(r) > 8 else None,
            'contact_1': tekst(r[9]) if len(r) > 9 else None,
            'signalen': tekst(r[10]) if len(r) > 10 else None,
            'zekerheid': tekst(r[11]) if len(r) > 11 else None,
        }
        k = ALIAS.get(sleutel(naam), sleutel(naam))
        if k in uit:  # samenvoegen: lege velden aanvullen
            for veldnaam, waarde in p.items():
                if waarde not in (None, False) and uit[k].get(veldnaam) in (None, False):
                    uit[k][veldnaam] = waarde
            # de langste/officiele naam houden
            if len(naam) > len(uit[k]['bedrijfsnaam']):
                uit[k]['bedrijfsnaam'] = naam
        else:
            uit[k] = p
    return list(uit.values())


# ---------- import ----------

BRONVELDEN = ['prio', 'plaats', 'sector', 'leverancier_2015', 'systeem_2015', 'gebruikers_2015', 'micc_2015',
              'ooit_ontevreden', 'interesse_cloud', 'geen_klant_meer', 'niet_benaderen', 'organisatie_nu',
              'contact_1', 'contact_2', 'signalen', 'zekerheid', 'bron', 'opmerking']


def main():
    pad = sys.argv[1]
    zorg_voor_collectie()
    wb = openpyxl.load_workbook(pad, data_only=True)
    rijen = lees_micc(wb['Bellen MiCC']) + lees_apply(wb['Oud beheer Apply'])

    # Niet benaderen geldt voor de organisatie, ook als die op beide lijsten staat
    # (Robba = bestaande klant Roba Metals; Univé Alblasserwaard = DO NOT CONTACT).
    verboden = {sleutel(p['bedrijfsnaam']) for p in rijen if p.get('niet_benaderen')}
    for p in rijen:
        if sleutel(p['bedrijfsnaam']) in verboden:
            p['niet_benaderen'] = True

    bestaand = api('GET', '/items/Prospects?limit=-1&fields=id,lijst,bedrijfsnaam,status')
    bekend = {(b['lijst'], sleutel(b['bedrijfsnaam'])): b for b in bestaand.get('data', [])}

    nieuw, bijgewerkt = [], 0
    for p in rijen:
        was_gebeld = p.pop('_was_gebeld', False)
        p['bedrijf'] = BEDRIJF
        b = bekend.get((p['lijst'], sleutel(p['bedrijfsnaam'])))
        if b:
            upd = {k: p.get(k) for k in BRONVELDEN if k in p}
            if p.get('niet_benaderen') and b.get('status') in (None, 'nieuw', 'nummer_gezocht'):
                upd['status'] = 'niet_benaderen'
            api('PATCH', f"/items/Prospects/{b['id']}", upd)
            bijgewerkt += 1
            continue
        p['status'] = 'niet_benaderen' if p.get('niet_benaderen') else ('gebeld' if was_gebeld else 'nieuw')
        p['pogingen'] = 1 if was_gebeld else 0
        nieuw.append(p)

    for start in range(0, len(nieuw), 100):
        r = api('POST', '/items/Prospects', nieuw[start:start + 100])
        if '_error' in r:
            sys.exit('Import mislukt: ' + r['_error'])
    print(f'Nieuw: {len(nieuw)}, bijgewerkt: {bijgewerkt}, totaal in bron: {len(rijen)}')


if __name__ == '__main__':
    main()
