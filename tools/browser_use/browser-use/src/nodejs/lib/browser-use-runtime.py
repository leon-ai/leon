"""Small verified operations layered on the pre-imported Browser Use CLI helpers."""

import hashlib
import json
import os
import signal
import time
import uuid
from functools import wraps
from pathlib import Path

from browser_harness import helpers as _leon_helpers


_LEON_WAIT_SECONDS = 10
_LEON_MAX_WAIT_SECONDS = 30
_LEON_DOWNLOAD_SECONDS = 20
_LEON_POLL_SECONDS = 0.1
_LEON_DEFAULT_ITEMS = 40
_LEON_MAX_ITEMS = 80
_LEON_TEXT_LIMIT = 3_000
_LEON_ITEM_TEXT_LIMIT = 300
_LEON_LABEL_LIMIT = 200
_LEON_HREF_LIMIT = 1_000
_LEON_TAB_RECOVERY_LIMIT = 10
_LEON_FUNCTION = os.environ.get('LEON_BROWSER_FUNCTION')
_LEON_ACTIONS = []
_LEON_POINTERS = []
_LEON_PAGE_POINTERS = []
_LEON_INPUT_ACTIVITY = []
_LEON_DIALOG_PENDING = 'browser_dialog_pending'
_LEON_TAB_UNAVAILABLE = 'browser_tab_unavailable'
_LEON_TAB_ERRORS = ('tab-closed', 'tab-released', 'tab-changed', 'tab-taken')
_LEON_DIALOG_RECOVERY = (
    'Inspect the dialog message and confirm its tab before responding through '
    'Browser Use run with Page.handleJavaScriptDialog. Accept or dismiss only '
    'as authorized by the task; ask the owner if the choice is unclear. '
    'Do not replay the triggering action or use Cua as a workaround. '
    'Browser access and OS permission approvals require owner action.'
)


class BrowserWorkflowError(RuntimeError):
    """A recoverable browser state, distinct from a failed Python program."""

    def __init__(self, code, message, observation=None):
        super().__init__(message)
        self.code = code
        self.observation = observation


# Keep upstream helpers, but never let their implicit-session recovery choose
# another page. This adapter lives only in this tool's CLI subprocess.
_leon_native_send = _leon_helpers._send
_leon_native_switch = _leon_helpers.switch_tab
_LEON_TARGET_ID = None
_LEON_SESSION_ID = None
_LEON_RECORDING_TAB_ID = None


def _leon_tab_unavailable(tabs):
    """Report live candidates without directing task input to a different tab."""
    message = ('The selected tab is no longer available. Inspect a listed tab before continuing.'
               if tabs else 'No web tab is available. Open a web tab in the configured browser and retry.')
    observation = {'ready': False, 'error_code': _LEON_TAB_UNAVAILABLE, 'effect': 'not_sent',
                   'tabs': [{'tab_id': tab['targetId'], 'title': tab['title'][:_LEON_LABEL_LIMIT]}
                            for tab in tabs[:_LEON_TAB_RECOVERY_LIMIT]],
                   'total_tabs': len(tabs)}
    return BrowserWorkflowError(_LEON_TAB_UNAVAILABLE, message, observation)


def switch_tab(target, activate=False):
    """Bind page commands to this exact target without querying the old renderer."""
    global _LEON_TARGET_ID, _LEON_SESSION_ID
    target_id = _leon_helpers._target_id(target)
    if _LEON_RECORDING_TAB_ID is not None:
        if target_id != _LEON_RECORDING_TAB_ID:
            raise BrowserWorkflowError('recording_tab_changed', 'Keep the demonstration in the recorded tab.')
        if activate:
            activate_tab(target_id)
        return _LEON_SESSION_ID
    # Let the daemon validate ownership and the observed URL and reuse its
    # attachment. A failed switch must never fall back to the previous page.
    _LEON_TARGET_ID, _LEON_SESSION_ID = '', None
    if not isinstance(target_id, str) or not target_id:
        raise BrowserWorkflowError('invalid_tab', 'Use an observed, nonempty tab ID. No page command sent.')
    try:
        session = _leon_native_switch(target, activate=activate)
    except RuntimeError as error:
        if str(error).partition(':')[0] not in _LEON_TAB_ERRORS:
            raise
        raise _leon_tab_unavailable(_leon_available_tabs()) from error
    _LEON_TARGET_ID, _LEON_SESSION_ID = target_id, session
    return session


def _leon_available_tabs():
    return [tab for tab in list_tabs(include_chrome=False) if tab.get('owner') != 'taken']


def _leon_select_tab(tab_id=None, recover=False):
    """Discover an existing page for reads without creating a blank tab."""
    if tab_id not in (None, 'current'):
        switch_tab(tab_id)
        return
    if not recover:
        switch_tab(current_tab())
        return
    # current_tab() creates a fresh tab for a new owner. Inspection should
    # use a single unambiguous page, or ask for a choice without sending input.
    status = _leon_native_send({'meta': 'connection_status'})
    if status.get('page'):
        switch_tab(status['page'])
        return
    tabs = _leon_available_tabs()
    if len(tabs) != 1:
        raise _leon_tab_unavailable(tabs)
    switch_tab(tabs[0])


def _leon_send(request, **kwargs):
    """Use explicit sessions so daemon recovery cannot replay input on another tab."""
    if _LEON_TARGET_ID == '' and request.get('meta') not in ('tabs', 'switch_tab'):
        raise BrowserWorkflowError('invalid_tab', 'Select an observed tab before continuing.')
    if request.get('meta') == 'current_tab' and _LEON_TARGET_ID is not None:
        return _leon_native_send({'method': 'Target.getTargetInfo',
                                 'params': {'targetId': _LEON_TARGET_ID}}, **kwargs)['result']['targetInfo']
    if request.get('meta') == 'session' and _LEON_SESSION_ID is not None:
        return {'session_id': _LEON_SESSION_ID}
    method = request.get('method')
    if method and not method.startswith('Target.') and not request.get('session_id'):
        if _LEON_SESSION_ID is None:
            target = _LEON_TARGET_ID or _leon_native_send({'meta': 'current_tab'})['targetId']
            switch_tab(target)
        request = {**request, 'session_id': _LEON_SESSION_ID}
    started_at = time.time_ns() // 1_000_000
    result = _leon_native_send(request, **kwargs)
    if method and method.startswith('Input.'):
        _leon_save_input_activity(started_at, time.time_ns() // 1_000_000)
    return result


def new_tab(url='about:blank'):
    """Create a distinct tab and navigate once, preserving its identity on failure."""
    global _LEON_TARGET_ID, _LEON_SESSION_ID
    if _LEON_RECORDING_TAB_ID is not None:
        raise BrowserWorkflowError('recording_tab_changed', 'Keep the demonstration in the recorded tab.')
    _LEON_TARGET_ID, _LEON_SESSION_ID = '', None
    tab = _leon_native_send({'meta': 'new_tab', 'reuse': False})
    target_id = tab['target_id']
    _LEON_TARGET_ID, _LEON_SESSION_ID = target_id, tab['session_id']
    if url != 'about:blank':
        goto_url(url)
    return target_id


_leon_helpers._send = _leon_send
_leon_helpers.switch_tab = switch_tab
_leon_helpers.new_tab = new_tab


def _leon_save_input_activity(started_at, ended_at):
    """Protect delivered input during video trimming without retaining keys or text."""
    journal = os.environ.get('LEON_BROWSER_INPUT_ACTIVITY')
    if not journal:
        return
    try:
        _LEON_INPUT_ACTIVITY.append({'tab_id': _LEON_TARGET_ID,
                                     'startedAt': started_at, 'endedAt': ended_at})
        destination = Path(journal)
        temporary = destination.with_suffix('.tmp')
        temporary.write_text(json.dumps(_LEON_INPUT_ACTIVITY), encoding='utf-8')
        temporary.replace(destination)
    except Exception:
        # Optional timing evidence must not change successful input delivery.
        pass


def _leon_save_actions():
    """Persist outcomes even if user code catches an error or is interrupted."""
    journal = os.environ.get('LEON_BROWSER_ACTIONS')
    if journal:
        destination = Path(journal)
        temporary = destination.with_suffix('.tmp')
        temporary.write_text(json.dumps(_LEON_ACTIONS), encoding='utf-8')
        temporary.replace(destination)


def _leon_pointer_event(x, y, clicked):
    """Measure a dispatched point in the viewport or outer window being recorded."""
    try:
        tab_id = current_tab()['targetId']
        if tab_id == _LEON_RECORDING_TAB_ID:
            viewport = cdp('Page.getLayoutMetrics')['cssVisualViewport']
            page_x, page_y = float(x) / viewport['clientWidth'], float(y) / viewport['clientHeight']
            if 0 <= page_x <= 1 and 0 <= page_y <= 1:
                return {'at': time.time_ns() // 1_000_000, 'x': page_x, 'y': page_y,
                        'click': clicked, 'tab_id': tab_id}
            return None

        # Use native bounds: page-visible outer dimensions can differ from the captured window.
        bounds = cdp('Browser.getWindowForTarget', targetId=tab_id)['bounds']
        viewport = cdp('Page.getLayoutMetrics')['cssVisualViewport']
        zoom = float(viewport['zoom'])
        border = (bounds['width'] - viewport['clientWidth'] * zoom) / 2
        top = bounds['height'] - viewport['clientHeight'] * zoom - border
        window_x = (border + float(x) * zoom) / bounds['width']
        window_y = (top + float(y) * zoom) / bounds['height']
        if 0 <= window_x <= 1 and 0 <= window_y <= 1:
            return {'at': time.time_ns() // 1_000_000, 'x': window_x, 'y': window_y,
                    'click': clicked, 'tab_id': tab_id}
    except Exception:
        # Optional recording telemetry must not change browser input delivery.
        return None
    return None


def _leon_save_pointer(event):
    """Keep recording telemetry separate from action-outcome convergence evidence."""
    if event is None:
        return
    if event['tab_id'] == _LEON_RECORDING_TAB_ID:
        _LEON_PAGE_POINTERS.append(event)
        return
    _LEON_POINTERS.append(event)
    journal = os.environ.get('LEON_BROWSER_POINTERS')
    if journal:
        destination = Path(journal)
        temporary = destination.with_suffix('.tmp')
        temporary.write_text(json.dumps(_LEON_POINTERS), encoding='utf-8')
        temporary.replace(destination)


_leon_native_click = click_at_xy
_leon_native_scroll = scroll


def click_at_xy(x, y, button='left', clicks=1):
    """Record a pointer click only after upstream delivered its input successfully."""
    event = _leon_pointer_event(x, y, True)
    result = _leon_native_click(x, y, button=button, clicks=clicks)
    _leon_save_pointer(event)
    return result


def scroll(x, y, dy=-300, dx=0):
    """Retain the observed scroll position without inventing a click."""
    event = _leon_pointer_event(x, y, False)
    result = _leon_native_scroll(x, y, dy=dy, dx=dx)
    _leon_save_pointer(event)
    return result


_leon_helpers.click_at_xy = click_at_xy
_leon_helpers.scroll = scroll


def _leon_operation(name):
    """Publish action evidence for Leon's existing convergence checks."""
    def decorate(function):
        @wraps(function)
        def execute(target, *args, **kwargs):
            record = {'action': name, 'target': target, 'tab_id': current_tab()['targetId'],
                      'effect': 'not_sent', 'success': False}
            if name == 'fill':
                value = args[0] if args else kwargs.get('value', '')
                record['value_hash'] = hashlib.sha256(str(value).encode()).hexdigest()
            _LEON_ACTIONS.append(record)
            _leon_save_actions()
            try:
                result = function(target, *args, **kwargs)
                record.update({'success': True, 'effect': 'observed'})
                return result
            except BaseException as error:
                record['error_code'] = getattr(error, 'code', 'outcome_timeout' if isinstance(error, TimeoutError) else 'operation_failed')
                record['message'] = str(error)
                raise
            finally:
                try:
                    observation = _leon_snapshot('button,a,input,textarea,select,[role="dialog"]', 0, 20)
                    record['state_id'] = observation['state_id']
                    if not record['success']:
                        record['observation'] = observation
                except Exception:
                    # Preserve the action outcome if navigation interrupted inspection.
                    pass
                _leon_save_actions()
        return execute
    return decorate


def _leon_interrupted(signum, frame):
    """Let active download cleanup run when the CLI's execution budget expires."""
    raise BrowserWorkflowError('canceled', 'Browser script interrupted. Inspect partial effects before retrying.')


signal.signal(signal.SIGTERM, _leon_interrupted)
signal.signal(signal.SIGINT, _leon_interrupted)


_LEON_DOM = r"""
const visible = e => e.checkVisibility({checkVisibilityCSS:true, checkOpacity:true}) &&
  !e.closest('[inert],[aria-hidden="true"]');
const text = (root, limit) => {
  if (!root) return '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let result = '', node;
  while (result.length < limit && (node = walker.nextNode())) {
    if (node.parentElement && visible(node.parentElement)) result += ' ' + node.textContent.trim();
  }
  return result.trim().slice(0, limit);
};
const context = (e, limit) => {
  const row = e.closest('tr,[role="row"],li,[role="listitem"]');
  return row ? text(row, limit) : '';
};
const selectorFor = e => {
  const parts = [];
  while (e && e !== document.documentElement) {
    if (e.id && document.querySelectorAll('#' + CSS.escape(e.id)).length === 1) {
      parts.unshift('#' + CSS.escape(e.id));
      return parts.join(' > ');
    }
    parts.unshift(e.localName + ':nth-child(' + (Array.from(e.parentElement.children).indexOf(e) + 1) + ')');
    const candidate = parts.join(' > ');
    if (Array.from(document.querySelectorAll(candidate)).filter(visible).length === 1) return candidate;
    e = e.parentElement;
  }
  return ['html', ...parts].join(' > ');
};
"""


def _leon_dialog_observation():
    """Read the harness's buffered dialog without evaluating frozen page JS."""
    dialog = _leon_helpers._send({'meta': 'pending_dialog'}).get('dialog')
    if not dialog:
        return None
    # The upstream cache is browser-wide, not attributed to our selected tab.
    # Surface it as evidence only; never automatically accept it.
    return {
        'ready': False, 'error_code': _LEON_DIALOG_PENDING,
        'dialog': dialog, 'dialog_scope': 'browser',
        'state_id': hashlib.sha256(json.dumps(dialog, sort_keys=True).encode()).hexdigest()[:16],
        'recovery': _LEON_DIALOG_RECOVERY
    }


def _leon_ready():
    """Give interactive pages a live renderer before checking their DOM state."""
    if dialog := _leon_dialog_observation():
        raise BrowserWorkflowError(_LEON_DIALOG_PENDING, _LEON_DIALOG_RECOVERY, dialog)
    # Background tabs may pause animation and leave real controls at opacity zero.
    # Upstream attachment alone does not activate the tab.
    activate_tab(current_tab())
    leon_wait("document.body !== null && document.readyState !== 'loading'")


def _leon_snapshot(selector, offset, limit):
    """Extract only bounded, rendered evidence; no action or navigation retry."""
    if offset < 0 or not 1 <= limit <= _LEON_MAX_ITEMS:
        raise ValueError(f"Use offset >= 0 and limit between 1 and {_LEON_MAX_ITEMS}.")
    if dialog := _leon_dialog_observation():
        return dialog
    result = js("(() => {" + _LEON_DOM + f"""
      const nodes = Array.from(document.querySelectorAll({json.dumps(selector)})).filter(visible);
      const items = nodes.slice({offset}, {offset + limit}).map(e => ({{
        selector: selectorFor(e), tag: e.localName, role: e.getAttribute('role'),
        text: text(e, {_LEON_ITEM_TEXT_LIMIT}), label: (e.getAttribute('aria-label') || e.getAttribute('placeholder') || '').slice(0, {_LEON_LABEL_LIMIT}),
        context: context(e, {_LEON_ITEM_TEXT_LIMIT}),
        href: e.getAttribute('href')?.length <= {_LEON_HREF_LIMIT} ? e.getAttribute('href') : null,
        href_omitted: e.getAttribute('href')?.length > {_LEON_HREF_LIMIT},
        disabled: e.matches(':disabled,[aria-disabled="true"]'),
        ...(e.hasAttribute('aria-busy') ? {{busy:e.getAttribute('aria-busy') === 'true'}} : {{}}),
        ...(e.hasAttribute('aria-controls') ? {{controls:e.getAttribute('aria-controls')}} : {{}}),
        ...(e.localName === 'select' ? {{multiple:e.multiple, options_total:e.options.length,
          options:Array.from(e.options).slice(0, {_LEON_MAX_ITEMS}).map(o => ({{
            value:o.value, label:o.label, selected:o.selected, disabled:o.matches(':disabled')
          }}))}} : {{}})
      }}));
      return {{url: location.href, title: document.title, text: text(document.body, {_LEON_TEXT_LIMIT}),
        items, total: nodes.length, next_offset: nodes.length > {offset + limit} ? {offset + limit} : null}};
    }})()""")
    result['tab_id'] = current_tab()['targetId']
    # Inspection scope must not affect the state used to recognize repeated input.
    evidence = js("(() => {" + _LEON_DOM + f"return [location.href, text(document.body, {_LEON_TEXT_LIMIT})];" + "})()")
    result['state_id'] = hashlib.sha256(json.dumps(evidence).encode()).hexdigest()[:16]
    return result


def leon_observe(selector='a,button,input,textarea,select,[role="button"],[role="dialog"],dialog,tr,[role="row"]', offset=0, limit=_LEON_DEFAULT_ITEMS):
    """Return a ready, compact page inventory with reusable target descriptors."""
    try:
        _leon_ready()
    except BrowserWorkflowError as error:
        if error.code != _LEON_DIALOG_PENDING:
            raise
        return error.observation
    result = _leon_snapshot(selector, offset, limit)
    if result.get('dialog'):
        return result
    if not result['text']:
        # Hydration can start after document readiness; do not return an empty
        # application shell as though its inventory were complete.
        try:
            result = leon_wait(lambda: (r if r.get('dialog') or r['text'] else None) if (r := _leon_snapshot(selector, offset, limit)) else None, timeout=2)
        except BrowserWorkflowError as error:
            if error.code != _LEON_DIALOG_PENDING:
                raise
            return error.observation
        except TimeoutError:
            result['ready'] = False
    return result


def leon_navigate(url, tab_id=None):
    """Send one navigation and inspect its destination after the frame commits."""
    _leon_select_tab(tab_id)
    if dialog := _leon_dialog_observation():
        return dialog
    navigation = goto_url(url)
    if navigation.get('errorText') or navigation.get('isDownload'):
        raise BrowserWorkflowError('navigation_failed', navigation.get('errorText') or 'The URL started a download.')
    if loader_id := navigation.get('loaderId'):
        # A previous document can still answer JavaScript while the new one loads.
        leon_wait(lambda: cdp('Page.getFrameTree')['frameTree']['frame']['loaderId'] == loader_id)
    else:
        # Same-document navigation, such as a fragment link, keeps its loader.
        leon_wait('location.href === ' + json.dumps(url))
    return {**leon_observe(), 'requested_url': url}


def leon_wait(condition, timeout=_LEON_WAIT_SECONDS):
    """Wait for a read-only JS expression or Python predicate; never repeat input."""
    if not 0 < timeout <= _LEON_MAX_WAIT_SECONDS:
        raise ValueError(f"Wait timeout must be between 0 and {_LEON_MAX_WAIT_SECONDS} seconds.")
    deadline = time.monotonic() + timeout
    while True:
        if dialog := _leon_dialog_observation():
            raise BrowserWorkflowError(_LEON_DIALOG_PENDING, _LEON_DIALOG_RECOVERY, dialog)
        result = condition() if callable(condition) else js(condition)
        if result:
            return result
        if time.monotonic() >= deadline:
            raise TimeoutError("Expected browser outcome was not observed. Inspect before retrying input.")
        time.sleep(min(_LEON_POLL_SECONDS, max(0, deadline - time.monotonic())))


def _leon_target(target, filling=False):
    """Reject ambiguous, hidden, disabled or covered targets before trusted input."""
    _leon_ready()
    descriptor = target if isinstance(target, dict) else {'selector': target}
    selector = descriptor['selector']

    def resolve():
        return js("(() => {" + _LEON_DOM + f"""
      const target = {json.dumps(descriptor)};
      const nodes = Array.from(document.querySelectorAll({json.dumps(selector)})).filter(visible)
        .filter(e => (!target.text || text(e, {_LEON_ITEM_TEXT_LIMIT}) === target.text) &&
          (!target.tag || e.localName === target.tag) && (!target.label ||
          (e.getAttribute('aria-label') || e.getAttribute('placeholder') || '') === target.label) &&
          (!target.context || context(e, {_LEON_ITEM_TEXT_LIMIT}) === target.context));
      if (nodes.length !== 1) return {{code: nodes.length ? 'ambiguous_target' : 'target_not_ready'}};
      const e = nodes[0];
      if (!visible(e) || e.matches(':disabled') || e.closest('[aria-disabled="true"]'))
        return {{code:'target_not_ready'}};
      if ({json.dumps(filling)} && (!e.matches('input,textarea') || e.readOnly))
        return {{code:'not_editable'}};
      e.scrollIntoView({{block:'center', inline:'center', behavior:'instant'}});
      const r = e.getBoundingClientRect();
      const x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2;
      const y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !e.contains(hit)) return {{code:'target_covered'}};
      return {{point:[x, y], selector:selectorFor(e), tag:e.localName}};
    }})()""")
    result = resolve()
    if result.get('code') in ('target_not_ready', 'target_covered'):
        # Only readiness is retried, never the input itself.
        try:
            result = leon_wait(lambda: (r if not r.get('code') else None) if (r := resolve()) else None, timeout=2)
        except TimeoutError:
            pass
    if result.get('code'):
        raise BrowserWorkflowError(result['code'], 'No input sent. Inspect the returned controls and use an observed target.')
    return result


def _leon_dispatch(point):
    """Mark delivery uncertain before sending input, including interrupted calls."""
    _LEON_ACTIONS[-1]['effect'] = 'unverifiable'
    _leon_save_actions()
    click_at_xy(*point)


@_leon_operation('click')
def leon_click(target, expect=None, timeout=_LEON_WAIT_SECONDS):
    """Click once with trusted input and require a new, explicit postcondition."""
    if expect is not None and not callable(expect) and not isinstance(expect, str):
        raise ValueError("expect must be a read-only JS expression or Python predicate.")
    if not 0 < timeout <= _LEON_MAX_WAIT_SECONDS:
        raise ValueError(f"Click timeout must be between 0 and {_LEON_MAX_WAIT_SECONDS} seconds.")
    resolved = _leon_target(target)
    before = _leon_snapshot('button,a,[role="dialog"]', 0, 20)
    tabs = {t['targetId'] for t in list_tabs()}
    if expect is not None and (expect() if callable(expect) else js(expect)):
        raise BrowserWorkflowError('already_satisfied', 'Expected outcome already holds. No input sent.')
    _leon_dispatch(resolved['point'])
    if expect is not None:
        return leon_wait(expect, timeout)

    # Focusing a form control need not navigate or change the page's text.
    # Report focus only; selecting a value and submitting are separate actions.
    if resolved['tag'] in ('select', 'input', 'textarea'):
        leon_wait(f"document.activeElement === document.querySelector({json.dumps(resolved['selector'])})", timeout)
        return {'control_focused': True, 'observation': leon_observe()}

    def changed():
        new_tabs = [t for t in list_tabs() if t['targetId'] not in tabs]
        if new_tabs:
            return {'new_tabs': new_tabs}
        after = _leon_snapshot('button,a,[role="dialog"]', 0, 20)
        return {'observation': after} if before['state_id'] != after['state_id'] else None

    return leon_wait(changed, timeout)


@_leon_operation('fill')
def leon_fill(target, value):
    """Focus a visible text field with trusted input and verify the entered value."""
    resolved = _leon_target(target, filling=True)
    selector = resolved['selector']
    _leon_dispatch(resolved['point'])
    if not js(f"document.activeElement === document.querySelector({json.dumps(selector)})"):
        raise RuntimeError("Target did not receive focus. No text sent.")
    fill_input(selector, value)
    leon_wait(f"document.querySelector({json.dumps(selector)})?.value === {json.dumps(value)}")
    # Do not echo potentially sensitive input such as authentication codes.
    return {"value_verified": True}


@_leon_operation('select')
def leon_select(target, value):
    """Select an observed HTML option using trusted keys, then verify its identity."""
    resolved = _leon_target(target)
    selector = json.dumps(resolved['selector'])
    if resolved['tag'] != 'select':
        raise BrowserWorkflowError('not_select', 'Use click and inspect for a custom combobox; select requires an HTML select control.')
    state = js(f"""(() => {{
      const e = document.querySelector({selector});
      return {{multiple:e.multiple, options:Array.from(e.options).map((o,index) => ({{
        index, value:o.value, disabled:o.matches(':disabled') || o.hidden || o.parentElement.hidden
      }}))}};
    }})()""")
    if state['multiple']:
        raise BrowserWorkflowError('multiple_select', 'This helper selects one option. Inspect and handle multi-select controls explicitly in Browser Use.')
    matches = [o for o in state['options'] if o['value'] == value]
    if len(matches) != 1 or matches[0]['disabled']:
        raise BrowserWorkflowError('option_unavailable', 'Use a unique, enabled option value from inspect. No input sent.')
    enabled = [o for o in state['options'] if not o['disabled']]
    option = matches[0]
    _leon_dispatch(resolved['point'])
    leon_wait(f"document.activeElement === document.querySelector({selector})")
    # Navigate the real picker; never assign .value or synthesize change events.
    press_key('Home')
    for _ in range(enabled.index(option)):
        press_key('ArrowDown')
    press_key('Enter')
    leon_wait(f"""(() => {{const e=document.querySelector({selector});
      return e?.selectedIndex === {option['index']} && e.value === {json.dumps(value)};}})()""")
    return {'selection_verified': True, 'selected_index': option['index']}


@_leon_operation('download')
def leon_download(target, expected_text=None, timeout=_LEON_DOWNLOAD_SECONDS):
    """Wait for a native download, then return file and PDF identity evidence."""
    if not 0 < timeout <= _LEON_MAX_WAIT_SECONDS:
        raise ValueError(f"Download timeout must be between 0 and {_LEON_MAX_WAIT_SECONDS} seconds.")
    if expected_text is not None and (not isinstance(expected_text, list) or not expected_text or
                                      any(not isinstance(item, str) or not item.strip() for item in expected_text)):
        raise ValueError("expected_text must be a nonempty list of observed document identity strings.")
    # Resolve prerequisites before changing browser behavior or sending input.
    from pypdfium2 import PdfDocument

    point = _leon_target(target)['point']
    tabs = {t['targetId'] for t in list_tabs()}
    frame_id = cdp('Page.getFrameTree')['frameTree']['frame']['id']
    directory = Path(os.environ['LEON_BROWSER_ARTIFACTS']) / str(uuid.uuid4())
    directory.mkdir(parents=True)
    download = None

    def completed():
        nonlocal download
        for event in drain_events():
            params = event.get('params', {})
            if event.get('method') == 'Browser.downloadWillBegin' and params.get('frameId') == frame_id:
                if download is not None and download['guid'] != params['guid']:
                    raise RuntimeError("Multiple downloads started. Inspect the download directory before continuing.")
                download = params
            if event.get('method') == 'Browser.downloadProgress' and download and params.get('guid') == download['guid']:
                if params.get('state') == 'canceled':
                    raise RuntimeError("Browser canceled the download.")
                if params.get('state') == 'completed':
                    return True
        if any(t['targetId'] not in tabs for t in list_tabs()):
            raise BrowserWorkflowError('download_opened_tab', 'A new tab opened instead of a download. Inspect that tab before downloading.')
        return False

    drain_events()
    _LEON_ACTIONS[-1]['download_override_active'] = True
    _leon_save_actions()
    try:
        cdp('Browser.setDownloadBehavior', behavior='allowAndName', downloadPath=str(directory), eventsEnabled=True)
        _leon_dispatch(point)
        leon_wait(completed, timeout)
        source = directory / download['guid']
        leon_wait(lambda: source.is_file(), timeout=2)
        size = source.stat().st_size
        if not size:
            raise RuntimeError("Downloaded file is empty.")
        filename = Path(download['suggestedFilename'].replace('\\', '/')).name
        target = directory / (filename if filename not in ('', '.', '..') else download['guid'])
        source.rename(target)
        with target.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            stream.seek(0)
            is_pdf = stream.read(5) == b'%PDF-'
        result = {"completed": True, "path": str(target), "size_bytes": size,
                  "sha256": digest, "identity_verified": False}
        if target.suffix.lower() == '.pdf' or is_pdf or expected_text:
            # PDFium resolves embedded font mappings that can turn punctuation
            # into null characters in pure-Python extraction of real invoices.
            with PdfDocument(target) as document:
                pages = len(document)
                if not pages:
                    raise RuntimeError(f"Downloaded PDF has no pages: {target}")
                parts = []
                for page in document:
                    text_page = page.get_textpage()
                    try:
                        parts.append(text_page.get_text_bounded())
                    finally:
                        text_page.close()
                        page.close()
                content = '\n'.join(parts)
            result.update({"pages": pages, "text": content[:_LEON_TEXT_LIMIT],
                           "text_truncated": len(content) > _LEON_TEXT_LIMIT})
            if expected_text:
                normalized = ' '.join(content.split()).casefold()
                if not all(' '.join(item.split()).casefold() in normalized for item in expected_text):
                    _LEON_ACTIONS[-1]['download'] = {k: v for k, v in result.items() if k != 'text'}
                    raise BrowserWorkflowError('document_identity_mismatch', f"Downloaded PDF identity does not match. Inspect {target} before retrying.")
                result['identity_verified'] = True
        _LEON_ACTIONS[-1]['download'] = {k: v for k, v in result.items() if k != 'text'}
        return result
    finally:
        # Restore normal owner downloads even when the action or validation fails.
        cdp('Browser.setDownloadBehavior', behavior='default', eventsEnabled=False)
        _LEON_ACTIONS[-1]['download_override_active'] = False
        _leon_save_actions()


def _leon_act(params):
    switch_tab(params.pop('tab_id'))
    operation = {'click': leon_click, 'fill': leon_fill, 'select': leon_select, 'download': leon_download}
    return operation[params.pop('action')](**params)


def _leon_command(name, parameters):
    """Start each structured request with fresh evidence and an unbound tab."""
    global _LEON_FUNCTION, _LEON_TARGET_ID, _LEON_SESSION_ID
    _LEON_FUNCTION = name
    _LEON_TARGET_ID = _LEON_SESSION_ID = None
    _LEON_ACTIONS.clear()
    _LEON_POINTERS.clear()
    _LEON_PAGE_POINTERS.clear()
    _LEON_INPUT_ACTIVITY.clear()

    def dispatch():
        if name == 'inspect':
            _leon_select_tab(parameters.pop('tab_id', None), recover=True)
            return leon_observe(**parameters)
        if name == 'navigate':
            return leon_navigate(**parameters)
        if name == 'act' and parameters.get('action') != 'download':
            return _leon_act(parameters)
        raise ValueError('Unsupported browser worker command.')

    _leon_execute(dispatch)


def _leon_execute(code):
    """Verify the browser connection before running and journaling task code."""
    # The daemon can outlive remote debugging access. Recheck it using only a
    # read before creating the journal that marks entry to the task.
    list_tabs()
    _leon_save_actions()

    try:
        if callable(code):
            print(json.dumps(code()))
        else:
            exec(compile(code, '<browser-script>', 'exec'), globals())
    except BaseException as error:
        result = {'error_code': getattr(error, 'code', 'script_failed'), 'message': str(error)}
        if observation := getattr(error, 'observation', None):
            result['observation'] = observation
        print(json.dumps(result))
        raise SystemExit(1)
    finally:
        _leon_save_actions()
