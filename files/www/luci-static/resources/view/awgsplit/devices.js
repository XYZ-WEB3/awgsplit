'use strict';
'require view';
'require ui';
'require uci';
'require dom';
'require poll';
'require view.awgsplit.common as awg';

// Вкладка «Устройства»: закрепить телефон/ПК/ТВ за своим туннелем, группой или «без VPN».
// ЧТО идёт в VPN, решают общие правила; здесь выбирается только КУДА.

var txt = awg.txt;
var CONF = awg.CONF;
var MAX_DEVICES = 64;
var RE_MAC = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i;

function devices() { return awg.sections('device'); }
function tunnels() { return awg.sections('tunnel'); }
function groups() { return awg.sections('group'); }

function normMac(m) { return String(m || '').trim().toLowerCase().replace(/-/g, ':'); }

// случайный («частный») MAC: второй знак 2, 6, a или e
function randomMac(m) { return /^.[26ae]/.test(normMac(m)); }

function tunnelLabel(name) {
	var s = uci.get(CONF, name);
	return s ? awg.sectionLabel(s) : name;
}

return view.extend(Object.assign({
	load: function() {
		return Promise.all([
			awg.callStatus().catch(function() { return {}; }),
			awg.callClients().catch(function() { return []; }),
			uci.load(CONF)
		]);
	},

	render: function(data) {
		var self = this;
		this.status = data[0] || {};
		this.clients = Array.isArray(data[1]) ? data[1] : [];
		this.marker = awg.dirtyMarker();
		this.errBox = E('div');
		this.toolBox = E('div');
		this.listBox = E('div');
		this.stateNodes = {};

		var root = awg.page('Устройства', 'Закрепите устройство за своим туннелем: например, телефон всегда через «США», ' +
			'компьютер — через «Казахстан». Какие сайты идут через VPN, по-прежнему решают общие правила.', [
			awg.help('Как это работает', [
				E('ul', { 'class': 'awg-steps' }, [
					E('li', {}, [ E('strong', {}, txt('Только этот туннель. ')), E('span', {}, txt(
						'VPN-трафик устройства идёт только через выбранный туннель. Если включена защита (kill switch) и туннель упал, ' +
						'трафик блокируется: на другие туннели не переключается и напрямую не утекает. Без защиты — пойдёт напрямую.')) ]),
					E('li', {}, [ E('strong', {}, txt('Группа. ')), E('span', {}, txt(
						'Через группу с её запасными туннелями: упал основной — устройство переходит на следующий по порядку.')) ]),
					E('li', {}, [ E('strong', {}, txt('Без VPN. ')), E('span', {}, txt('Всё напрямую, даже сайты из списков.')) ]),
					E('li', {}, [ E('strong', {}, txt('Как роутер узнаёт устройство. ')), E('span', {}, txt(
						'По MAC-адресу (надёжнее) или по IP. На телефонах выключите для своей сети «Частный адрес Wi-Fi» ' +
						'(iPhone) или «Случайный MAC» (Android) — иначе после переподключения телефон получит новый MAC и роутер его не узнает.')) ])
				])
			], !awg.sections('device').length),
			this.errBox,
			this.marker.node,
			this.toolBox,
			this.listBox
		]);

		this.draw();
		poll.add(function() {
			return awg.callStatus().then(function(st) { if (st) { self.status = st; self.updateStates(); } }).catch(function() {});
		}, 10);
		return root;
	},

	changed: function() { this.marker.mark(); },

	// ---------------------------------------------------------------- состояние «сейчас»
	liveState: function(name) {
		var list = Array.isArray(this.status.devices) ? this.status.devices : [];
		return list.filter(function(d) { return d.name === name; })[0] || null;
	},

	stateContent: function(name) {
		var s = uci.get(CONF, name) || {};
		if (s.enabled === '0') return [ awg.badge('off', '○ Выключено') ];
		var d = this.liveState(name);
		if (!d) return [ awg.badge('off', '○ Ещё не применено'), E('div', { 'class': 'awg-muted awg-small' },
			txt('Состояние появится после «Сохранить и применить».')) ];
		var b;
		if (d.kind === 'direct') b = awg.badge('info', '→ Без VPN, всё напрямую');
		else if (d.route === 'tunnel' && d.state === 'degraded') b = awg.badge('warn', '◐ Через запасной «' + tunnelLabel(d.via) + '»');
		else if (d.route === 'tunnel') b = awg.badge('ok', '● Через «' + tunnelLabel(d.via) + '»');
		else if (d.route === 'blocked') b = awg.badge('bad', '✕ Туннель не работает — VPN-трафик заблокирован');
		else if (d.route === 'direct') b = awg.badge('warn', '⚠ Туннель не работает — идёт напрямую');
		else b = awg.badge('off', '○ Нет данных');
		var on = Array.isArray(d.online) ? d.online : [];
		return [ b, E('div', { 'class': 'awg-muted awg-small' }, txt(on.length ? 'в сети: ' + on.join(', ') :
			(awg.list(s.mac).length ? 'сейчас не в сети' : 'узнаётся по IP'))) ];
	},

	updateStates: function() {
		var self = this;
		Object.keys(this.stateNodes).forEach(function(name) {
			var d = self.liveState(name);
			awg.patch(self.stateNodes[name], [ d, uci.get(CONF, name, 'enabled') ], function() { return self.stateContent(name); });
		});
		this.drawErrors();
	},

	drawErrors: function() {
		var errs = (Array.isArray(this.status.errors) ? this.status.errors : []).filter(function(e) { return /устройств/.test(e); });
		awg.patch(this.errBox, errs, function() {
			return errs.length ? awg.banner('warn', 'Не все устройства применены', [ E('ul', {}, errs.map(function(e) {
				return E('li', {}, txt(e));
			})) ]) : [];
		});
	},

	// ---------------------------------------------------------------- куда направлять
	targetOptions: function(cur) {
		var opts = [ [ '', '— выберите —' ] ], known = { '': 1, direct: 1 };
		tunnels().forEach(function(t) {
			known[t['.name']] = 1;
			opts.push([ t['.name'], 'Туннель «' + awg.sectionLabel(t) + '» — только он' + (t.enabled === '0' ? ' (выключен)' : '') ]);
		});
		groups().forEach(function(g) {
			known[g['.name']] = 1;
			opts.push([ g['.name'], 'Группа «' + awg.sectionLabel(g) + '» — с запасными туннелями' + (g.enabled === '0' ? ' (выключена)' : '') ]);
		});
		opts.push([ 'direct', 'Без VPN — всё напрямую' ]);
		if (cur && !known[cur]) opts.push([ cur, '«' + cur + '» (удалён — выберите другое)' ]);
		return opts;
	},

	targetKind: function(v) {
		if (!v) return '';
		if (v === 'direct') return 'direct';
		var t = uci.get(CONF, v, '.type');
		return t === 'tunnel' || t === 'group' ? t : 'missing';
	},

	// ---------------------------------------------------------------- проверки
	addrOwner: function(addr, skip) {
		var hit = null;
		devices().forEach(function(d) {
			if (hit || d['.name'] === skip) return;
			var all = awg.list(d.mac).map(normMac).concat(awg.list(d.ip));
			if (all.indexOf(addr) >= 0) hit = d;
		});
		return hit;
	},

	validMacs: function(name, text) {
		var toks = awg.splitTokens(text);
		var bad = toks.filter(function(t) { return !RE_MAC.test(t); });
		if (bad.length) return 'Не похоже на MAC-адрес (aa:bb:cc:dd:ee:ff): ' + bad.slice(0, 3).join(', ');
		for (var i = 0; i < toks.length; i++) {
			var o = this.addrOwner(normMac(toks[i]), name);
			if (o) return 'MAC ' + normMac(toks[i]) + ' уже указан у устройства «' + awg.sectionLabel(o) + '»';
		}
		return true;
	},

	validIps: function(name, text) {
		var r = awg.validCidrText(text);
		if (r !== true) return r;
		var toks = awg.splitTokens(text);
		for (var i = 0; i < toks.length; i++) {
			var o = this.addrOwner(toks[i], name);
			if (o) return 'IP ' + toks[i] + ' уже указан у устройства «' + awg.sectionLabel(o) + '»';
		}
		return true;
	},

	// ---------------------------------------------------------------- добавление / удаление
	addDevice: function(c) {
		if (devices().length >= MAX_DEVICES) return;
		var name = awg.uniqueName('dev');
		uci.add(CONF, 'device', name);
		uci.set(CONF, name, 'enabled', '1');
		if (c && c.name) uci.set(CONF, name, 'label', c.name);
		if (c && c.mac) uci.set(CONF, name, 'mac', [ normMac(c.mac) ]);
		var first = tunnels().filter(function(t) { return t.enabled !== '0'; })[0];
		if (first) uci.set(CONF, name, 'target', first['.name']);
		uci.set(CONF, name, 'killswitch', '1');
		this.changed();
		this.draw();
		// сразу к полю названия нового устройства
		var inp = document.getElementById('awg-dev-label-' + name);
		if (inp) { inp.focus(); if (inp.scrollIntoView) inp.scrollIntoView({ block: 'center' }); }
	},

	removeDevice: function(name) {
		var self = this;
		ui.showModal(txt('Удалить устройство «' + tunnelLabel(name) + '»?'), [
			E('p', {}, txt('Устройство снова пойдёт по общим правилам. Само устройство и его подключение к Wi-Fi не затрагиваются.')),
			E('div', { 'class': 'awg-btns', 'style': 'justify-content:flex-end' }, [
				E('button', { 'class': 'btn', 'type': 'button', 'click': ui.hideModal }, txt('Отмена')),
				E('button', { 'class': 'btn cbi-button-negative', 'type': 'button', 'click': function() {
					uci.remove(CONF, name);
					ui.hideModal();
					self.changed();
					self.draw();
				} }, txt('Удалить'))
			])
		]);
	},

	// Окно выбора из устройств, которые роутер видит (DHCP + кто сейчас в сети).
	// onPick(client) — для нового устройства или для заполнения MAC у существующего.
	pickClient: function(title, onPick, allowManual) {
		var self = this;
		var box = E('div', {}, [ E('p', { 'class': 'spinning' }, txt('Загружаю список…')) ]);
		ui.showModal(txt(title), [
			box,
			E('div', { 'class': 'awg-btns', 'style': 'justify-content:flex-end;margin-top:10px' }, [
				allowManual ? E('button', { 'class': 'btn cbi-button-add', 'type': 'button', 'click': function() {
					ui.hideModal(); onPick(null);
				} }, txt('Ввести MAC/IP вручную')) : '',
				E('button', { 'class': 'btn', 'type': 'button', 'click': ui.hideModal }, txt('Отмена'))
			])
		]);
		awg.callClients().catch(function() { return self.clients; }).then(function(list) {
			if (Array.isArray(list)) self.clients = list;
			var rows = self.clients.slice().sort(function(a, b) { return (b.online ? 1 : 0) - (a.online ? 1 : 0); });
			if (!rows.length) {
				dom.content(box, awg.muted('Роутер пока не видит ни одного устройства. Подключите устройство к Wi-Fi или введите MAC/IP вручную.'));
				return;
			}
			dom.content(box, [
				awg.muted('Нажмите на устройство. Названия берутся из DHCP — потом их можно поменять на свои.'),
				E('div', { 'style': 'max-height:420px;overflow:auto' }, rows.map(function(c) {
					var owner = self.addrOwner(normMac(c.mac));
					return E('div', { 'class': 'awg-member' }, [
						E('div', { 'class': 'awg-grow' }, [
							E('strong', {}, txt(c.name || 'без имени')),
							E('div', { 'class': 'awg-muted awg-small' }, txt((c.ip || 'IP неизвестен') + ' · ' + c.mac +
								(randomMac(c.mac) ? ' · похоже на случайный MAC' : ''))),
							owner ? E('div', { 'class': 'awg-small' }, txt('уже добавлено как «' + awg.sectionLabel(owner) + '»')) : ''
						]),
						awg.badge(c.online ? 'ok' : 'off', c.online ? 'в сети' : 'не в сети'),
						E('button', { 'class': 'btn cbi-button-action', 'type': 'button', 'disabled': owner ? '' : null, 'click': function() {
							ui.hideModal(); onPick(c);
						} }, txt('Выбрать'))
					]);
				}))
			]);
		});
	},

	// ---------------------------------------------------------------- карточка устройства
	devicePanel: function(s) {
		var self = this, name = s['.name'];
		var enabled = s.enabled !== '0';

		var en = E('input', { 'type': 'checkbox', 'checked': enabled ? '' : null });
		en.addEventListener('change', function() {
			uci.set(CONF, name, 'enabled', en.checked ? '1' : '0');
			self.changed();
			self.updateStates();
		});

		var label = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'id': 'awg-dev-label-' + name,
			'value': s.label || '', 'placeholder': 'например, Мой телефон', 'maxlength': '40' });
		var lErr = awg.bindField(this.checks, label, {
			name: 'Устройство ' + name,
			validate: function(v) { return v.trim() ? true : 'Дайте устройству название — так проще его найти'; },
			set: function(v) { awg.setOpt(name, 'label', v.trim()); self.changed(); }
		});

		var tgt = awg.select(this.targetOptions(s.target || ''), s.target || '', { 'style': 'width:100%' });
		var ksBox = E('div');
		var tErr = awg.bindField(this.checks, tgt, {
			name: 'Устройство «' + (s.label || name) + '»',
			validate: function(v) {
				var k = self.targetKind(v);
				if (!k) return 'Выберите, куда направлять устройство';
				if (k === 'missing') return 'Такого туннеля или группы больше нет — выберите другое';
				return true;
			},
			set: function(v) { awg.setOpt(name, 'target', v); self.changed(); },
			after: function() { drawKs(); }
		});

		function drawKs() {
			var k = self.targetKind(uci.get(CONF, name, 'target'));
			var ks = uci.get(CONF, name, 'killswitch') !== '0';
			if (k === 'tunnel') {
				var tn = uci.get(CONF, name, 'target');
				dom.content(ksBox, [
					awg.checkbox('Если туннель не работает — блокировать (kill switch)', ks, function(v) {
						uci.set(CONF, name, 'killswitch', v ? '1' : '0'); self.changed(); drawKs();
					}, ks ? 'VPN-трафик устройства никогда не уйдёт ни в другой туннель, ни напрямую.' :
						'Защита выключена: пока туннель не работает, сайты из списков пойдут напрямую — с вашего настоящего IP.'),
					uci.get(CONF, tn, 'enabled') === '0' ? awg.banner('warn', 'Этот туннель выключен',
						'Включите его на вкладке «Туннели», иначе устройство пойдёт по общим правилам.') : ''
				]);
			} else if (k === 'group') {
				var gid = uci.get(CONF, name, 'target');
				dom.content(ksBox, [
					awg.muted('Защита (kill switch) — как настроено у группы на вкладке «Группы и списки».'),
					uci.get(CONF, gid, 'enabled') === '0' ? awg.banner('warn', 'Эта группа выключена',
						'Включите её на вкладке «Группы и списки», иначе устройство пойдёт по общим правилам.') : ''
				]);
			} else if (k === 'direct') {
				dom.content(ksBox, awg.muted('Все сайты пойдут напрямую с вашего настоящего IP, VPN для устройства не используется.'));
			} else dom.content(ksBox, []);
		}
		drawKs();

		var macs = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': awg.list(s.mac).join(', '),
			'placeholder': 'aa:bb:cc:dd:ee:ff' });
		var macHint = E('div', { 'class': 'awg-small' });
		function drawMacHint() {
			var rnd = awg.splitTokens(macs.value).filter(function(m) { return RE_MAC.test(m) && randomMac(m); });
			dom.content(macHint, rnd.length ? [ awg.badge('warn', '⚠ Похоже на случайный MAC'),
				E('span', {}, txt(' — если телефон меняет MAC, отключите для этой сети «Частный адрес» / «Случайный MAC» либо укажите IP.')) ] : []);
		}
		var mErr = awg.bindField(this.checks, macs, {
			name: 'MAC устройства «' + (s.label || name) + '»',
			validate: function(v) { return self.validMacs(name, v); },
			set: function(v) { awg.setOpt(name, 'mac', awg.splitTokens(v).map(normMac)); self.changed(); },
			after: function() { drawMacHint(); awg.runChecks(self.checks); }
		});
		drawMacHint();

		var ips = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': awg.list(s.ip).join(', '),
			'placeholder': 'например, 192.168.1.50' });
		var iErr = awg.bindField(this.checks, ips, {
			name: 'IP устройства «' + (s.label || name) + '»',
			validate: function(v) {
				var r = self.validIps(name, v);
				if (r !== true) return r;
				if (!awg.splitTokens(v).length && !awg.splitTokens(macs.value).length) return 'Укажите MAC или IP — иначе роутер не узнает устройство';
				return true;
			},
			set: function(v) { awg.setOpt(name, 'ip', awg.splitTokens(v)); self.changed(); },
			after: function() { awg.runChecks(self.checks); }
		});

		var pick = awg.button('Выбрать из подключённых…', 'cbi-button-neutral', function() {
			self.pickClient('Какое это устройство?', function(c) {
				if (!c) return;
				var cur = awg.splitTokens(macs.value).map(normMac);
				if (cur.indexOf(normMac(c.mac)) < 0) cur.push(normMac(c.mac));
				macs.value = cur.join(', ');
				awg.setOpt(name, 'mac', cur);
				if (!label.value.trim() && c.name) { label.value = c.name; awg.setOpt(name, 'label', c.name); }
				self.changed();
				drawMacHint();
				awg.runChecks(self.checks);
			}, false);
		});

		var stateNode = E('div');
		this.stateNodes[name] = stateNode;
		dom.content(stateNode, this.stateContent(name));

		return E('div', { 'class': 'awg-panel ' + (enabled ? 'awg-s-info' : '') }, [
			E('div', { 'class': 'awg-head' }, [
				E('div', { 'class': 'awg-title' }, [
					E('label', { 'class': 'awg-check' }, [ en, E('strong', {}, txt('Включено')) ]),
					stateNode
				]),
				E('div', { 'class': 'awg-btns' }, [
					E('span', { 'class': 'awg-muted awg-small' }, txt('id: ' + name)),
					E('button', { 'class': 'btn cbi-button-negative', 'type': 'button', 'click': function() { self.removeDevice(name); } }, txt('✕ Удалить'))
				])
			]),
			E('div', { 'class': 'awg-fields' }, [
				awg.field('Название', label, 'Для вас, можно по-русски: «Телефон», «Ноутбук Маши», «Телевизор».', lErr),
				awg.field('Куда направлять', tgt, 'Туннель или группа создаются на вкладках «Туннели» и «Группы и списки».', tErr)
			]),
			ksBox,
			E('div', { 'class': 'awg-fields' }, [
				awg.field('MAC-адрес', macs, [ E('span', {}, txt('Несколько — через запятую (например, Wi-Fi и кабель). ')), macHint ], mErr),
				awg.field('IP-адрес (необязательно)', ips, 'Если MAC неизвестен или меняется. IP лучше закрепить в «Сеть → DHCP».', iErr)
			]),
			E('div', { 'class': 'awg-row' }, [ pick ])
		]);
	},

	draw: function() {
		var self = this;
		this.checks = [];
		this.stateNodes = {};
		var list = devices();
		var full = list.length >= MAX_DEVICES;

		var hint = '';
		if (!tunnels().length)
			hint = awg.banner('warn', 'Туннелей пока нет', [
				E('span', {}, txt('Сначала добавьте VPN-сервер на вкладке ')),
				E('a', { 'href': L.url('admin/services/awgsplit/tunnels') }, txt('«Туннели»')),
				E('span', {}, txt(' — потом его можно будет выбрать здесь.'))
			]);
		else if (uci.get(CONF, 'global', 'enabled') === '0')
			hint = awg.banner('warn', 'Служба awgsplit выключена', 'Пока она выключена, привязки устройств не действуют.');

		dom.content(this.toolBox, [
			hint,
			E('div', { 'class': 'awg-row', 'style': 'margin-bottom:12px' }, [
				E('button', {
					'type': 'button', 'class': 'btn cbi-button-add',
					'disabled': full ? '' : null,
					'title': full ? 'Не больше ' + MAX_DEVICES + ' устройств' : null,
					'click': function() { self.pickClient('Добавить устройство', function(c) { self.addDevice(c); }, true); }
				}, txt('+ Добавить устройство')),
				E('span', { 'class': 'awg-count' }, txt('Устройств: ' + list.length + (full ? ' (максимум)' : '')))
			])
		]);

		dom.content(this.listBox, list.length ? list.map(function(s) { return self.devicePanel(s); }) :
			[ awg.card(null, [ E('p', {}, txt('Устройств пока нет — всё идёт по общим правилам. Нажмите «+ Добавить устройство» ' +
				'и выберите телефон или компьютер из списка подключённых.')) ]) ]);
		awg.runChecks(this.checks);
		this.drawErrors();
	},

	extraChecks: function() {
		var n = devices().length;
		return n > MAX_DEVICES ? [ 'Устройств ' + n + ', а можно не больше ' + MAX_DEVICES ] : [];
	}
}, awg.saveHandlers('draw')));
