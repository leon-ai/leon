"""Small verified operations layered on the pre-imported Browser Use CLI helpers."""

import hashlib
import json
import os
import runpy
import signal
import time
import uuid
from functools import wraps
from pathlib import Path

from browser_harness import helpers as _leon_helpers


_LEON_WAIT_SECONDS = 10
_LEON_ACTION_LIMIT = 8
_LEON_CONTROL_WAIT_SECONDS = 2
_LEON_CONTROLS = 'a,button,input,textarea,select,[role="button"],[role="dialog"],dialog,tr,[role="row"],[role="checkbox"],[role="tab"],[role="switch"]'
_LEON_MAX_WAIT_SECONDS = 30
_LEON_DOWNLOAD_SECONDS = 20
_LEON_POLL_SECONDS = 0.1
_LEON_ACTIVITY_WINDOW_MS = 100
_LEON_MUTATION_WAKES = 2
_LEON_DEFAULT_ITEMS = 40
_LEON_MAX_ITEMS = 80
_LEON_REF_LIMIT = _LEON_MAX_ITEMS * 4
_LEON_TEXT_LIMIT = 3_000
_LEON_ITEM_TEXT_LIMIT = 300
_LEON_LABEL_LIMIT = 200
_LEON_HREF_LIMIT = 1_000
_LEON_TAB_RECOVERY_LIMIT = 10
_LEON_FUNCTION = os.environ.get('LEON_BROWSER_FUNCTION')
# The isolated CLI and the warm worker share this source directory.
_LEON_ACCESSIBILITY = (runpy.run_path(os.environ['LEON_BROWSER_ACCESSIBILITY'])
                       if 'LEON_BROWSER_ACCESSIBILITY' in os.environ else None)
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


def _leon_tab_unavailable(tabs, *, ambiguous=False):
    """Report live candidates without directing task input to a different tab."""
    if not tabs:
        message = 'No web tab is available. Open a web tab in the configured browser and retry.'
    elif ambiguous:
        message = ('Multiple tabs are available and none is selected. Inspect with the matching tab_id. '
                   'If the intended tab is unclear, ask which tab to use.')
    else:
        message = 'The selected tab is no longer available. Inspect a listed tab by tab_id before continuing.'
    observation = {'ready': False, 'error_code': _LEON_TAB_UNAVAILABLE, 'effect': 'not_sent',
                   'tabs': [{'tab_id': tab['targetId'], 'title': tab['title'][:_LEON_LABEL_LIMIT]}
                            for tab in tabs[:_LEON_TAB_RECOVERY_LIMIT]],
                   'total_tabs': len(tabs), 'requires_tab_selection': ambiguous}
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
        raise _leon_tab_unavailable(tabs, ambiguous=len(tabs) > 1)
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
    # Coalesce bursts on one tab. Persist at the start of each short window
    # and flush the last end time even if a later operation fails.
    if _LEON_INPUT_ACTIVITY:
        last = _LEON_INPUT_ACTIVITY[-1]
        if last['tab_id'] == _LEON_TARGET_ID and 0 <= ended_at - last['startedAt'] < _LEON_ACTIVITY_WINDOW_MS:
            last['endedAt'] = ended_at
            return
    _LEON_INPUT_ACTIVITY.append({'tab_id': _LEON_TARGET_ID, 'startedAt': started_at, 'endedAt': ended_at})
    _leon_flush_input_activity()


def _leon_flush_input_activity():
    journal = os.environ.get('LEON_BROWSER_INPUT_ACTIVITY')
    if not journal or not _LEON_INPUT_ACTIVITY:
        return
    try:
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
        def execute(target, *args, _next_control=None, **kwargs):
            record = {'action': name, 'target': target, 'tab_id': current_tab()['targetId'],
                      'effect': 'not_sent', 'success': False}
            if isinstance(target, dict) and target.get('ref'):
                record['ref'] = target['ref']
            if name in ('fill', 'append'):
                value = args[0] if args else kwargs.get('value', '')
                record['value_hash'] = hashlib.sha256(str(value).encode()).hexdigest()
            _LEON_ACTIONS.append(record)
            _leon_save_actions()
            result = None
            try:
                result = function(target, *args, **kwargs)
                if (name == 'click' and not args and kwargs.get('expect') is None and
                        (result.get('state_changed') or result.get('movement_verified'))):
                    result['observation'] = _leon_followup(_next_control) or leon_observe(
                        limit=_LEON_MAX_ITEMS if result.get('movement_verified') else _LEON_DEFAULT_ITEMS)
                # A page refresh is evidence to inspect, not proof of the
                # requested effect. Preserve uncertainty in the action journal.
                uncertain = ((name == 'click' and isinstance(result, dict) and result.get('page_changed')) or
                             (name == 'upload' and not result['selection_verified']))
                record.update({'success': True, 'effect': 'unverifiable' if uncertain else 'observed'})
                # Batches omit intermediate results. Keep the control-specific
                # check distinct from a click that only moved focus.
                if name == 'click' and isinstance(result, dict):
                    if result.get('state_changed') is True:
                        record['state_changed'] = True
                    if result.get('movement_verified') is True:
                        record['movement_verified'] = True
                return result
            except BaseException as error:
                record['error_code'] = getattr(error, 'code', 'outcome_timeout' if isinstance(error, TimeoutError) else 'operation_failed')
                record['message'] = str(error)
                raise
            finally:
                try:
                    # A normal click already read the changed page. Reuse
                    # only a helper-owned result, never an expect callback.
                    observation = None
                    if isinstance(result, dict) and (name == 'upload' or
                            (name == 'click' and not args and kwargs.get('expect') is None)):
                        observation = result.get('observation')
                    if observation is None and record['success'] and _next_control:
                        observation = _leon_followup(_next_control)
                    if observation is None:
                        observation = _leon_snapshot(_LEON_CONTROLS, 0, _LEON_DEFAULT_ITEMS)
                    record['state_id'] = observation['state_id']
                    # Reuse the verification read for a single input. Click
                    # already returns its own outcome, which can be a new tab.
                    if not record['success'] or (_LEON_FUNCTION == 'act' and name in ('fill', 'append', 'select')
                                                 and observation.get('tab_id') == record['tab_id']):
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
// A matching layout box can have no clickable area, including a collapsed row.
const rendered = e => visible(e) && Array.from(e.getClientRects()).some(r => r.width > 0 && r.height > 0);
const text = (root, limit) => {
  if (!root) return '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let result = '', node;
  while (result.length < limit && (node = walker.nextNode())) {
    // Textarea defaults and editable HTML are values, including inside labels and rows.
    const parent = node.parentElement;
    if (parent && !parent.isContentEditable && parent.localName !== 'textarea' && visible(parent))
      result += ' ' + node.textContent.trim();
  }
  return result.trim().slice(0, limit);
};
// Use accessible naming relationships for native and ARIA-labelled fields.
// A containing label's text excludes the control value.
const labelFor = (e, limit) => {
  const ids = e.getAttribute('aria-labelledby')?.trim();
  const named = ids && ids.split(/\s+/).map(id => e.getRootNode().getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ');
  return (named || e.getAttribute('aria-label') ||
    Array.from(e.labels || [], label => text(label, limit)).join(' ').trim() ||
    e.getAttribute('placeholder') || e.getAttribute('title') || '').slice(0, limit);
};
const context = (e, limit) => {
  const row = e.closest('tr,[role="row"],li,[role="listitem"]');
  return row ? text(row, limit) : '';
};
const controlState = e => {
  const state = {};
  for (const name of ['pressed', 'expanded', 'checked', 'selected']) {
    const value = e.getAttribute('aria-' + name);
    if (value !== null) state[name] = value;
  }
  if (e.matches('input[type=checkbox],input[type=radio]')) state.checked = String(e.checked);
  return state;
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
    // Later focus checks and the browser helper use querySelector, which
    // also sees hidden siblings. The selector must be unique in the DOM.
    if (document.querySelectorAll(candidate).length === 1) return candidate;
    e = e.parentElement;
  }
  return ['html', ...parts].join(' > ');
};
"""


_LEON_ITEM = f"""
        ...controlState(e), tag: e.localName, role: e.getAttribute('role'),
        text: text(e, {_LEON_ITEM_TEXT_LIMIT}), label: labelFor(e, {_LEON_LABEL_LIMIT}),
        context: context(e, {_LEON_ITEM_TEXT_LIMIT}),
        ...(e.localName === 'input' ? {{type:e.type}} : {{}}),
        href: e.getAttribute('href')?.length <= {_LEON_HREF_LIMIT} ? e.getAttribute('href') : null,
        href_omitted: e.getAttribute('href')?.length > {_LEON_HREF_LIMIT},
        disabled: e.matches(':disabled') || !!e.closest('[aria-disabled="true"]'),
        ...(e.hasAttribute('aria-busy') ? {{busy:e.getAttribute('aria-busy') === 'true'}} : {{}}),
        ...(e.hasAttribute('aria-controls') ? {{controls:e.getAttribute('aria-controls')}} : {{}}),
        ...(e.localName === 'select' ? {{multiple:e.multiple, options_total:e.options.length,
          options:Array.from(e.options).slice(0, {_LEON_MAX_ITEMS}).map(o => ({{
            value:o.value, label:o.label, selected:o.selected, disabled:o.matches(':disabled')
          }}))}} : {{}})
"""

# Evaluate on a resolved CDP object. Ordinary controls stay in their
# existing DOM inventory, retaining the selector for scripts and forms.
_LEON_ACCESSIBLE_ITEM = _LEON_DOM + f"""
  if (e.nodeType !== 1 || !rendered(e) || (window === top && e.getRootNode() === document &&
      e.matches({json.dumps(_LEON_CONTROLS)}))) return null;
  return {{generation:[performance.timeOrigin,location.href],
    scope:window !== top ? 'frame' : e.getRootNode() === document ? 'accessibility' : 'shadow',
    ...(window === top ? {{}} : {{origin:self.origin}}),
    {_LEON_ITEM}
  }};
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
    ready = "document.body !== null && document.readyState !== 'loading'"
    if js("document.hasFocus() && " + ready):
        return
    activate_tab(_LEON_TARGET_ID or current_tab())
    leon_wait(ready)


def _leon_ref_hints():
    """Share only lookup hints across the worker, CLI downloads and restarts."""
    directory = os.environ.get('LEON_BROWSER_ARTIFACTS')
    if not directory:
        return None, {}
    key = hashlib.sha256(str(_LEON_TARGET_ID).encode()).hexdigest()[:16]
    path = Path(directory) / f'controls-{key}.json'
    try:
        hints = json.loads(path.read_text(encoding='utf-8'))
        if isinstance(hints, dict):
            return path, hints
    except (OSError, ValueError):
        pass
    return path, {}


def _leon_snapshot(selector, offset, limit):
    """Extract only bounded, rendered evidence; no action or navigation retry."""
    if offset < 0 or not 1 <= limit <= _LEON_MAX_ITEMS:
        raise ValueError(f"Use offset >= 0 and limit between 1 and {_LEON_MAX_ITEMS}.")
    if dialog := _leon_dialog_observation():
        return dialog
    result = js("(() => {" + _LEON_DOM + f"""
      const nodes = Array.from(document.querySelectorAll({json.dumps(selector)})).filter(rendered);
      const items = nodes.slice({offset}, {offset + limit}).map(e => ({{
        selector: selectorFor(e), {_LEON_ITEM}
      }}));
      // The convergence guard compares the same scope even for filtered reads.
      const controls = Array.from(document.querySelectorAll(
        'select,input[type=checkbox],input[type=radio],[aria-pressed],[aria-expanded],[aria-checked],[aria-selected]'
      )).slice(0, {_LEON_MAX_ITEMS}).map(e => [e.selectedIndex, controlState(e)]);
      return {{controls, generation: performance.timeOrigin, url: location.href, title: document.title, text: text(document.body, {_LEON_TEXT_LIMIT}),
        items, total: nodes.length, next_offset: nodes.length > {offset + limit} ? {offset + limit} : null}};
    }})()""")
    if _LEON_ACCESSIBILITY and selector == _LEON_CONTROLS:
        extra, count, incomplete, text = _LEON_ACCESSIBILITY['discover'](
            _LEON_CONTROLS, _LEON_ACCESSIBLE_ITEM, max(0, offset - result['total']), limit - len(result['items']),
            _LEON_LABEL_LIMIT, result['text'], _LEON_TEXT_LIMIT)
        if text:
            result['accessible_text'] = text
            result['controls'].append(text)
        result['items'].extend(extra)
        result['total'] += count
        result['next_offset'] = offset + limit if result['total'] > offset + limit else None
        if incomplete:
            result['accessibility_incomplete'] = True
    result['tab_id'] = current_tab()['targetId']
    # Bind short references to this document and control identity. Mutable
    # values and selections are verified separately, never copied into a ref.
    document = (result['tab_id'], result['url'], result.pop('generation'))
    for item in result['items']:
        identity = [item.get(key) for key in ('selector', 'tag', 'role', 'text', 'label', 'context', 'href')]
        if hasattr(item, 'identity'):
            identity.append(item.identity)
            result['controls'].append([item['role'], item['text'], item['label'], item.get('checked'), item.get('pressed')])
        if 'type' in item:
            identity.append(item['type'])
        item['ref'] = hashlib.sha256(json.dumps([document, identity]).encode()).hexdigest()[:12]
    evidence = [result['url'], result['text'], result.pop('controls')]
    result['state_id'] = hashlib.sha256(json.dumps(evidence).encode()).hexdigest()[:16]
    return result


class _LeonPage(dict):
    """Keep dictionary access in scripts and emit a structured page for print(page)."""

    def __str__(self):
        return json.dumps(self, ensure_ascii=False)


def leon_observe(selector=_LEON_CONTROLS, offset=0, limit=_LEON_DEFAULT_ITEMS):
    """Return a ready, compact page inventory with reusable target descriptors."""
    # A script may inspect before any explicit switch. Resolve a read just
    # as inspect does, before a renderer command can create an empty tab.
    if _LEON_TARGET_ID is None:
        _leon_select_tab(recover=True)
    try:
        _leon_ready()
    except BrowserWorkflowError as error:
        if error.code != _LEON_DIALOG_PENDING:
            raise
        return error.observation
    result = _leon_snapshot(selector, offset, limit)
    if result.get('dialog'):
        return result

    def has_content(page):
        return page.get('dialog') or page['text'] or page.get('accessible_text') or page['items']

    if not has_content(result):
        # Hydration can start after document readiness; do not return an empty
        # application shell as though its inventory were complete.
        try:
            def hydrated():
                current = _leon_snapshot(selector, offset, limit)
                return current if has_content(current) else None

            result = leon_wait(hydrated, timeout=2)
        except BrowserWorkflowError as error:
            if error.code != _LEON_DIALOG_PENDING:
                raise
            return error.observation
        except TimeoutError:
            result['ready'] = False
    # An offset or custom query can expose controls outside the default
    # inventory. A selector can locate a candidate, never authorize input.
    if _LEON_FUNCTION != 'act' or offset or selector != _LEON_CONTROLS:
        path, hints = _leon_ref_hints()
        if path:
            for index, item in enumerate(result['items'], offset):
                hints.pop(item['ref'], None)
                hints[item['ref']] = item.get('selector', index)
            try:
                temporary = path.with_suffix(f'.{os.getpid()}.tmp')
                temporary.write_text(json.dumps(dict(list(hints.items())[-_LEON_REF_LIMIT:])), encoding='utf-8')
                temporary.replace(path)
            except OSError:
                # Normal actions can still resolve from a fresh inventory.
                pass
    return _LeonPage(result)


def _leon_screenshot(path, max_dim):
    """Pair visual evidence with a read from the same bound renderer."""
    _leon_select_tab(recover=True)
    capture_screenshot(path=path, max_dim=max_dim)
    try:
        return _leon_snapshot(_LEON_CONTROLS, 0, _LEON_DEFAULT_ITEMS)
    except BrowserWorkflowError:
        raise
    except (RuntimeError, TimeoutError):
        # Navigation can interrupt the extra read. Preserve the original image.
        return None


def leon_navigate(url, tab_id=None):
    """Send one navigation and inspect its destination after the frame commits."""
    _leon_select_tab(tab_id)
    if dialog := _leon_dialog_observation():
        return dialog
    _leon_load_url(url)
    return _LeonPage(leon_observe(), requested_url=url)


def _leon_load_url(url):
    """Wait for the requested document to commit before reading or printing it."""
    navigation = goto_url(url)
    if navigation.get('errorText') or navigation.get('isDownload'):
        raise BrowserWorkflowError('navigation_failed', navigation.get('errorText') or 'The URL started a download.')
    if loader_id := navigation.get('loaderId'):
        # A previous document can still answer JavaScript while the new one loads.
        leon_wait(lambda: cdp('Page.getFrameTree')['frameTree']['frame']['loaderId'] == loader_id)
    else:
        # Same-document navigation, such as a fragment link, keeps its loader.
        leon_wait('location.href === ' + json.dumps(url))


def _leon_export_pdf(url, path):
    """Print a fresh document and never replace an existing destination."""
    from base64 import b64decode
    from pypdfium2 import PdfDocument

    target = Path(path).expanduser()
    if not target.is_absolute() or target.suffix.lower() != '.pdf' or not target.parent.is_dir():
        raise ValueError('Choose an absolute .pdf path in an existing directory.')
    if target.exists():
        raise FileExistsError(f'Destination already exists: {target}')

    tab = new_tab()
    try:
        _leon_load_url(url)
        leon_wait("document.readyState === 'complete' && document.fonts.status === 'loaded'")
        frame = cdp('Page.getFrameTree')['frameTree']['frame']
        status = js("performance.getEntriesByType('navigation')[0]?.responseStatus")
        if frame.get('unreachableUrl') or not frame['url'].startswith(('https://', 'http://')) or (status and status >= 400):
            raise BrowserWorkflowError('navigation_failed', f'Cannot print an error page (status {status}).')
        data = b64decode(cdp('Page.printToPDF', printBackground=True)['data'], validate=True)
    finally:
        close_tab(tab)

    with PdfDocument(data) as document:
        pages = len(document)
        if not pages:
            raise RuntimeError('The rendered PDF has no pages.')
    # The destination may have appeared while Chromium was rendering.
    with target.open('xb') as output:
        output.write(data)
    return dict(url=frame['url'], requested_path=path, path=str(target), size_bytes=len(data), pages=pages)


def _leon_wait_for_mutation(delay):
    """Wake a verification read early. Only the original predicate can confirm an effect."""
    try:
        # Bound the IPC wait too. A background tab may throttle its own timer.
        cdp('Runtime.evaluate', awaitPromise=True, _response_timeout=delay + _LEON_POLL_SECONDS,
            expression="""new Promise(resolve => {
          const finish = () => {
            observer.disconnect();
            clearTimeout(timer);
            resolve(true);
          };
          const observer = new MutationObserver(finish);
          const timer = setTimeout(finish, """ + str(int(delay * 1_000)) + """);
          observer.observe(document, {subtree:true, childList:true, characterData:true});
        })""")
    except BrowserWorkflowError:
        raise
    except TimeoutError:
        return
    except RuntimeError:
        # Navigation can replace the observed document. Recheck the exact tab
        # through the normal read path, including its pending-dialog guard.
        time.sleep(delay)


def leon_wait(condition, timeout=_LEON_WAIT_SECONDS, *, wake_on_change=None):
    """Wait for a read-only JS expression or Python predicate; never repeat input."""
    if not 0 < timeout <= _LEON_MAX_WAIT_SECONDS:
        raise ValueError(f"Wait timeout must be between 0 and {_LEON_MAX_WAIT_SECONDS} seconds.")
    deadline = time.monotonic() + timeout
    # Only JS conditions are bound to this document. Python predicates can watch other tabs.
    if wake_on_change is None:
        wake_on_change = not callable(condition)
    wakes = _LEON_MUTATION_WAKES if wake_on_change else 0
    while True:
        if dialog := _leon_dialog_observation():
            raise BrowserWorkflowError(_LEON_DIALOG_PENDING, _LEON_DIALOG_RECOVERY, dialog)
        result = condition() if callable(condition) else js(condition)
        if result:
            return result
        if time.monotonic() >= deadline:
            message = "Expected browser outcome was not observed. Inspect before retrying input."
            if _LEON_FUNCTION == 'run' and isinstance(condition, str):
                # A script may be watching the source tab after a link opened elsewhere.
                message += (" For navigation, check list_tabs() and switch to a matching tab. If still on "
                            "the source page and no click is required, use goto_url once with the observed "
                            "link and verify the destination.")
            raise TimeoutError(message)
        delay = min(_LEON_POLL_SECONDS, max(0, deadline - time.monotonic()))
        # Bound early reads on busy pages. A missed event, a new tab or an
        # attribute-only change still gets the normal polling fallback.
        if wakes:
            wakes -= 1
            _leon_wait_for_mutation(delay)
        else:
            time.sleep(delay)


def _control_expression(resolved, body):
    """Use the same verification predicate in the control's own document or shadow tree."""
    if node := resolved.get('native'):
        return lambda: node.read(body)
    return f"(() => {{const e=document.querySelector({json.dumps(resolved['selector'])});{body}}})()"


def _read_control(resolved, body):
    expression = _control_expression(resolved, body)
    return expression() if callable(expression) else js(expression)


def _focus_check(resolved):
    if resolved.get('native'):
        return _control_expression(resolved, 'return document.hasFocus() && e.getRootNode().activeElement === e;')
    return (f"((nodes) => nodes.length === 1 && nodes[0] === document.activeElement)"
            f"(document.querySelectorAll({json.dumps(resolved['selector'])}))")


def _leon_target(target, filling=False):
    """Reject ambiguous, hidden, disabled or covered targets before trusted input."""
    _leon_ready()
    if hasattr(target, 'identity'):
        try:
            point = target.point()
            current = target.read(_LEON_ACCESSIBLE_ITEM)
        except (RuntimeError, KeyError, ZeroDivisionError) as error:
            raise BrowserWorkflowError('target_not_ready', 'Control changed or is covered. Inspect before continuing.') from error
        if (not current or current['disabled'] or current['generation'] != target.generation or
                current['label'] != target.dom_label or current['role'] != target.dom_role or
                any(current.get(k) != target.get(k) for k in ('tag', 'type', 'text', 'context', 'href'))):
            raise BrowserWorkflowError('stale_target', 'Inspect the current controls before continuing.')
        if filling and not target.read("return e.matches('input,textarea') && !e.readOnly && e.type !== 'file';"):
            raise BrowserWorkflowError('not_editable', 'Inspect the editable controls.')
        state = {k: current[k] for k in ('pressed', 'expanded', 'checked', 'selected') if k in current}
        return {'point': point, 'native': target, 'tag': current['tag'], 'state': state}
    descriptor = target if isinstance(target, dict) else {'selector': target}
    selector = descriptor['selector']

    def resolve(refocus=None):
        return js("(() => {" + _LEON_DOM + f"""
      const target = {json.dumps(descriptor)};
      const nodes = Array.from(document.querySelectorAll({json.dumps(selector)})).filter(rendered)
        .filter(e => (!target.text || text(e, {_LEON_ITEM_TEXT_LIMIT}) === target.text) &&
          (!target.tag || e.localName === target.tag) && (!target.label ||
          labelFor(e, {_LEON_LABEL_LIMIT}) === target.label) &&
          (!target.context || context(e, {_LEON_ITEM_TEXT_LIMIT}) === target.context));
      // Cards often link their image and title to the same destination.
      // Report the observed URL without guessing which control to click.
      if (nodes.length > 1 && nodes.every(a => a.matches('a[href]:not([download])') &&
          !a.closest('[aria-disabled="true"]') && a.href === nodes[0].href &&
          ['https:', 'http:'].includes(a.protocol) && !a.username && !a.password))
        return {{code:'ambiguous_target', href:nodes[0].href}};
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
      const selector = selectorFor(e);
      const field = {json.dumps(filling)} ? [performance.timeOrigin, location.href, selector,
        e.localName, e.type, e.name, labelFor(e, {_LEON_LABEL_LIMIT})] : null;
      const previous = {json.dumps(refocus)};
      if (previous) {{
        if (document.activeElement !== document.body || !document.hasFocus() ||
            JSON.stringify(previous) !== JSON.stringify(field)) return {{code:'focus_lost'}};
        e.focus({{preventScroll:true}});
      }}
      return {{point:[x, y], selector, tag:e.localName, state:controlState(e), field}};
    }})()""")
    result = resolve()
    # A known reference is not a selector. Never retarget input from a cached hint.
    if result.get('code') == 'target_not_ready' and isinstance(target, str) and target in _leon_ref_hints()[1]:
        raise BrowserWorkflowError('invalid_target', 'No input sent. This is a ref, not a CSS selector. '
                                   'Pass the matching item from leon_observe()["items"] or use act with the ref.')
    if result.get('code') in ('target_not_ready', 'target_covered'):
        # Only readiness is retried, never the input itself.
        try:
            result = leon_wait(lambda: (r if not r.get('code') else None) if (r := resolve()) else None, timeout=2)
        except TimeoutError:
            pass
    if result.get('href'):
        raise BrowserWorkflowError('ambiguous_target', 'No input sent. Multiple links share this destination: '
                                   + json.dumps(result['href']) + '. For read-only navigation use goto_url with '
                                   'that URL and verify it. For a required click, narrow the selector.')
    if result.get('code'):
        raise BrowserWorkflowError(result['code'], 'No input sent. Inspect the returned controls and use an observed target.')
    if filling:
        result['refocus'] = lambda field=result['field']: resolve(field)
    return result


def _leon_dispatch(point):
    """Mark delivery uncertain before sending input, including interrupted calls."""
    _LEON_ACTIONS[-1]['effect'] = 'unverifiable'
    _leon_save_actions()
    click_at_xy(*point)


def _leon_selection():
    """Read one unambiguous active position among sibling controls."""
    return js("(() => {" + _LEON_DOM + """
      const groups = [];
      for (const attr of ['aria-selected', 'aria-pressed']) {
        for (const node of document.querySelectorAll('[' + attr + '="true"]')) {
          if (!rendered(node)) continue;
          const parent = node.parentElement;
          const peers = Array.from(parent.children).filter(e => e.localName === node.localName &&
            e.getAttribute('role') === node.getAttribute('role') && e.hasAttribute(attr) && rendered(e));
          if (peers.length < 2) continue;
          groups.push({document:performance.timeOrigin, url:location.href, parent:selectorFor(parent),
            attr, size:peers.length, index:peers.indexOf(node)});
          if (groups.length > 1) return null;
        }
      }
      return groups[0] || null;
    })()""")


@_leon_operation('click')
def leon_click(target, expect=None, timeout=_LEON_WAIT_SECONDS, *, move=None):
    """Click once with trusted input and require a new, explicit postcondition."""
    if expect is not None and not callable(expect) and not isinstance(expect, str):
        raise ValueError("expect must be a read-only JS expression or Python predicate.")
    if not 0 < timeout <= _LEON_MAX_WAIT_SECONDS:
        raise ValueError(f"Click timeout must be between 0 and {_LEON_MAX_WAIT_SECONDS} seconds.")
    resolved = _leon_target(target)
    state = resolved.get('state')
    if move and resolved.get('native'):
        raise BrowserWorkflowError('ambiguous_selection', 'Move requires one group in the main document.')
    if move:
        position = _leon_selection()
        if not position or move not in ('previous', 'next') or state or expect is not None:
            raise BrowserWorkflowError('ambiguous_selection', 'Need one active group and a separate move button.')
        expected = {**position, 'index': position['index'] + (1 if move == 'next' else -1)}
        if not 0 <= expected['index'] < position['size']:
            raise BrowserWorkflowError('selection_boundary', 'The selection cannot move further.')
    # Toggle, movement and focus each have a local predicate. Only an
    # ordinary click compares full page inventories before and after input.
    focus_control = resolved['tag'] in ('select', 'input', 'textarea')
    compare_page = not move and not state and not focus_control and expect is None
    if compare_page:
        before = _leon_snapshot(_LEON_CONTROLS, 0, _LEON_DEFAULT_ITEMS)
    if move or compare_page:
        tabs = {t['targetId'] for t in list_tabs()}
    if expect is not None and (expect() if callable(expect) else js(expect)):
        raise BrowserWorkflowError('already_satisfied', 'Expected outcome already holds. No input sent.')
    _leon_dispatch(resolved['point'])
    if expect is not None:
        return leon_wait(expect, timeout)

    if move:
        # A banner, navigation or a different group cannot authorize the next input.
        def moved():
            current = _leon_selection()
            if current == expected:
                return True
            if current and current != position:
                raise BrowserWorkflowError('selection_changed', 'Unexpected selection. Inspect before continuing.')
            return False

        leon_wait(moved, min(timeout, _LEON_CONTROL_WAIT_SECONDS), wake_on_change=True)
        if any(tab['targetId'] not in tabs for tab in list_tabs()):
            raise BrowserWorkflowError('tab_changed', 'A new tab opened. Inspect before continuing.')
        return {'movement_verified': True}

    if state:
        # A ticker or a status banner cannot confirm a toggle. Require
        # the same control to expose a changed, still-present state.
        def toggled():
            after = _read_control(resolved, _LEON_DOM + 'return e && rendered(e) ? controlState(e) : null;')
            return after and any(key in after and after[key] != value for key, value in state.items())

        leon_wait(toggled, timeout)
        return {'state_changed': True}

    # Focusing a form control need not navigate or change the page's text.
    # Report focus only; selecting a value and submitting are separate actions.
    if focus_control:
        leon_wait(_focus_check(resolved), timeout)
        return {'control_focused': True, 'observation': leon_observe()}

    def changed():
        new_tabs = [t for t in list_tabs() if t['targetId'] not in tabs]
        if new_tabs:
            return {'new_tabs': new_tabs}
        after = _leon_snapshot(_LEON_CONTROLS, 0, _LEON_DEFAULT_ITEMS)
        if before['state_id'] != after['state_id'] or before['items'] != after.get('items'):
            return {'observation': after, 'page_changed': True}

    return leon_wait(changed, timeout, wake_on_change=True)


@_leon_operation('fill')
def leon_fill(target, value):
    """Focus a visible text field with trusted input and verify the entered value."""
    return _leon_edit(target, value, append=False)


@_leon_operation('append')
def leon_append(target, value):
    """Insert only the suffix and verify the complete value on the device."""
    return _leon_edit(target, value, append=True)


def _leon_edit(target, value, *, append):
    resolved = _leon_target(target, filling=True)
    if append and (resolved['tag'] != 'textarea' or not value):
        raise BrowserWorkflowError('not_editable', 'Append requires nonempty text and a textarea.')
    _leon_dispatch(resolved['point'])
    # Frameworks may focus the field on the next render. Wait for the
    # resolved field without clicking again or typing into a different one.
    try:
        leon_wait(_focus_check(resolved), timeout=2)
    except TimeoutError as error:
        # A render can drop focus onto the body. Recheck identity and hit testing
        # before restoring focus once, without replaying the click.
        if not resolved.get('refocus') or resolved['refocus']().get('code') or not js(_focus_check(resolved)):
            raise RuntimeError("Target did not receive focus. No text sent.") from error
    if resolved.get('native') or (resolved['tag'] == 'textarea' and value):
        # Replace a verified text selection in one edit. Keep the upstream
        # key events for framework-controlled inputs and clearing fields.
        value = value.replace('\r\n', '\n').replace('\r', '\n')
        selection = _read_control(resolved, f"""
          if (!e || e.localName !== {json.dumps(resolved['tag'])} || e !== e.getRootNode().activeElement ||
              e.readOnly || e.disabled ||
              getComputedStyle(e).webkitTextSecurity !== 'none') return false;
          const end = e.value.length, start = {json.dumps(append)} ? end : 0;
          if (e.selectionStart === null) {{
            if ({json.dumps(append)}) return false;
            e.select();
          }} else {{
            e.setSelectionRange(start, end);
            if (e.selectionStart !== start || e.selectionEnd !== end) return false;
          }}
          if (e !== e.getRootNode().activeElement) return false;
          return {json.dumps(append)} ? e.value : true;
        """)
        if (append and not isinstance(selection, str)) or (not append and selection is not True):
            raise BrowserWorkflowError('focus_lost', 'Field selection changed. No text sent.')
        if append and selection.endswith(value):
            raise BrowserWorkflowError('already_satisfied', 'Text already ends with that value. No text sent.')
        cdp('Input.insertText', text=value)
        if append:
            value = selection + value
    else:
        fill_input(resolved['selector'], value)
    leon_wait(_control_expression(resolved, f"return e?.value === {json.dumps(value)};"))
    # Do not echo potentially sensitive input such as authentication codes.
    return {"value_verified": True}


@_leon_operation('select')
def leon_select(target, value):
    """Select an observed HTML option using trusted keys, then verify its identity."""
    resolved = _leon_target(target)
    if resolved['tag'] != 'select':
        raise BrowserWorkflowError('not_select', 'Use click and inspect for a custom combobox; select requires an HTML select control.')
    state = _read_control(resolved, """
      return {multiple:e.multiple, selected:e.selectedIndex, options:Array.from(e.options).map((o,index) => ({
        index, value:o.value, initial:o.label.trim().slice(0,1).toLowerCase(), disabled:o.matches(':disabled') || o.hidden || o.parentElement.hidden
      }))};
    """)
    if state['multiple']:
        raise BrowserWorkflowError('multiple_select', 'This helper selects one option. Inspect and handle multi-select controls explicitly in Browser Use.')
    matches = [o for o in state['options'] if o['value'] == value]
    if len(matches) != 1 or matches[0]['disabled']:
        raise BrowserWorkflowError('option_unavailable', 'Use a unique, enabled option value from inspect. No input sent.')
    enabled = [o for o in state['options'] if not o['disabled']]
    option = matches[0]
    initial = option.get('initial', '')
    if state.get('selected') == option['index']:
        return {'selection_verified': True, 'selected_index': option['index']}
    # A native picker can swallow navigation keys sent to the renderer.
    # One key can choose a unique initial or advance between two matching
    # options. Longer prefixes could commit intermediate values on autosave.
    matching = [item['index'] for item in state['options'] if item.get('initial') == initial]
    adjacent = matching == [state.get('selected'), option['index']]
    if len(initial) == 1 and initial.isalnum() and (len(matching) == 1 or adjacent):
        _LEON_ACTIONS[-1]['effect'] = 'unverifiable'
        _leon_save_actions()
        if control := resolved.get('native'):
            with control.binding() as session:
                cdp('DOM.focus', session, backendNodeId=control.node)
        else:
            root = cdp('DOM.getDocument', depth=0)['root']
            node = cdp('DOM.querySelector', nodeId=root['nodeId'], selector=resolved['selector'])
            cdp('DOM.focus', nodeId=node['nodeId'])
        leon_wait(_focus_check(resolved))
        press_key(initial)
    else:
        _leon_dispatch(resolved['point'])
        leon_wait(_focus_check(resolved))
        press_key('Home')
        for _ in range(enabled.index(option)):
            press_key('ArrowDown')
        press_key('Enter')
    # Selection is local to the control. Reactive page updates need a
    # separate condition and must never cause the selection to be resent.
    check = f"return e?.selectedIndex === {option['index']} && e.value === {json.dumps(value)};"
    leon_wait(_control_expression(resolved, check), timeout=_LEON_CONTROL_WAIT_SECONDS)
    return {'selection_verified': True, 'selected_index': option['index']}


def _leon_validate_steps(steps, timeout):
    """Reject malformed batches before the first input can reach Chrome."""
    if timeout is not None and (type(timeout) not in (int, float) or not 0 < timeout <= _LEON_MAX_WAIT_SECONDS):
        raise ValueError(f"Timeout must be between 0 and {_LEON_MAX_WAIT_SECONDS} seconds.")
    if not isinstance(steps, list) or not 1 <= len(steps) <= _LEON_ACTION_LIMIT:
        raise ValueError(f'Use 1 to {_LEON_ACTION_LIMIT} steps.')
    expanded = []
    for step in steps:
        if (not isinstance(step, dict) or not isinstance(step.get('action'), str)
                or step['action'] not in ('click', 'fill', 'append', 'select', 'download', 'upload')
                or not isinstance(step.get('ref'), str) or not step['ref']):
            raise ValueError('Each step requires action and an observed ref.')
        if step['action'] == 'upload':
            if len(steps) != 1 or set(step) != {'action', 'ref', 'paths'}:
                raise ValueError('Use upload alone with ref and paths.')
            return steps
        if step['action'] == 'download':
            expected = step.get('expected_text', [])
            if (len(steps) != 1 or set(step) - {'action', 'ref', 'expected_text'}
                    or not isinstance(expected, list) or any(not isinstance(text, str) for text in expected)):
                raise ValueError('Use download alone with ref and optional expected_text.')
            return steps
        fields = {'action', 'ref'} if step['action'] == 'click' else {'action', 'ref', 'value'}
        count = step.get('repeat', 1)
        if step['action'] == 'click' and 'move' in step:
            if step['move'] not in ('previous', 'next'):
                raise ValueError('Use previous or next for move.')
            fields.add('move')
            if 'repeat' in step:
                fields.add('repeat')
        if set(step) != fields or not isinstance(step.get('value', ''), str):
            raise ValueError('Use value for edits and selections. Only a verified move click can repeat.')
        if type(count) is not int or count < 1 or len(expanded) + count > _LEON_ACTION_LIMIT:
            raise ValueError(f'Use at most {_LEON_ACTION_LIMIT} inputs including repetitions.')
        expanded.extend([step] * count)
    return expanded


def _leon_followup(next_control):
    """After local readback, re-resolve only the next known target. Never reuse a stale page."""
    if not next_control:
        return None
    ref, selector = next_control
    page = _leon_snapshot(selector, 0, 2)
    if page.get('dialog'):
        return page
    if page.get('total') == 1 and page['items'][0]['ref'] == ref and not page['items'][0]['disabled']:
        return page
    # A re-render may have replaced the target. Return a full recovery view.
    return None


def _leon_steps(steps, timeout=None):
    """Report exactly which inputs were never attempted, even after a partial failure."""
    steps = _leon_validate_steps(steps, timeout)
    try:
        return _leon_run_steps(steps, timeout)
    except (RuntimeError, TimeoutError, ValueError) as error:
        # A failed input without proof of non-delivery is never safe to replay.
        sent = sum(action['effect'] != 'not_sent' for action in _LEON_ACTIONS)
        error.remaining = len(steps) - sent
        raise


def _leon_run_steps(steps, timeout):
    """Check the full plan before input and each observed reference again before use."""
    operations = {'fill': leon_fill, 'append': leon_append, 'select': leon_select}

    selectors = {}
    hints = None

    def resolve(page, step, *, pending=False):
        nonlocal hints
        if page.get('dialog') or page.get('ready') is False:
            raise BrowserWorkflowError('page_pending', 'Inspect before continuing.', page)
        ref = step['ref']
        matches = [item for item in page.get('items', []) if item['ref'] == ref]
        if not matches:
            # Click verification may return a shorter view. Re-read just the
            # missing control and recompute its document-bound identity.
            if ref not in selectors and hints is None:
                _, hints = _leon_ref_hints()
            selector = selectors.get(ref, (hints or {}).get(ref))
            if isinstance(selector, int):
                current = _leon_snapshot(_LEON_CONTROLS, selector, 1)
                matches = [item for item in current.get('items', []) if item['ref'] == ref]
            if isinstance(selector, str) and selector:
                current = _leon_snapshot(selector, 0, 2)
                if current.get('dialog'):
                    raise BrowserWorkflowError('page_pending', 'Inspect before continuing.', current)
                if current.get('total') == 1 and current['items'][0]['ref'] == ref:
                    matches = current['items']
        if len(matches) != 1 or (matches[0]['disabled'] and not pending):
            raise BrowserWorkflowError('stale_target', 'Inspect the current controls before continuing.', page)
        if ref not in selectors and matches[0] in page['items']:
            selectors[ref] = matches[0].get('selector', page['items'].index(matches[0]))
        return matches[0]

    page = leon_observe(limit=_LEON_MAX_ITEMS)
    for index, step in enumerate(steps):
        # A selection can enable a later control. Its identity must already
        # exist, and the execution pass still checks enabled state every time.
        item = resolve(page, step, pending=index > 0 and bool(step.get('move')))
        if step['action'] == 'append' and (item['tag'] != 'textarea' or not step['value']):
            raise BrowserWorkflowError('not_editable', 'Append requires nonempty text and a textarea.', page)
        if step.get('move') and hasattr(item, 'identity'):
            raise BrowserWorkflowError('ambiguous_selection', 'Move requires one group in the main document.', page)
        if step.get('move') and (item['tag'] != 'button' and item.get('role') != 'button'):
            raise BrowserWorkflowError('not_a_button', 'Use a separate button to move the selection.', page)
        if step['action'] == 'click' and not step.get('move') and index + 1 < len(steps) and not any(
                key in item for key in ('pressed', 'checked', 'expanded', 'selected')):
            raise BrowserWorkflowError('check_effect', 'Put a click without a verifiable control state last.', page)
        if step['action'] == 'select':
            if item.get('multiple'):
                raise BrowserWorkflowError('multiple_select', 'Inspect multi-select controls separately.', page)
            choices = [o for o in item.get('options', []) if o['value'] == step['value'] and not o['disabled']]
            if len(choices) != 1:
                raise BrowserWorkflowError('option_unavailable', 'Inspect available option values.', page)
        if step['action'] == 'fill' and item['tag'] not in ('input', 'textarea'):
            raise BrowserWorkflowError('not_editable', 'Inspect editable controls.', page)

    for index, step in enumerate(steps):
        item = resolve(page, step)
        next_control = None
        if index + 1 < len(steps):
            ref = steps[index + 1]['ref']
            selector = selectors.get(ref)
            if isinstance(selector, str):
                next_control = (ref, selector)
        target = item if hasattr(item, 'identity') else {k: item[k] for k in ('ref', 'selector', 'tag', 'text', 'label', 'context') if item.get(k)}
        op = step['action']
        if op == 'upload':
            return leon_upload(target, step['paths'])
        if op == 'download':
            return leon_download(target, step.get('expected_text'), timeout or _LEON_DOWNLOAD_SECONDS)
        if op == 'click':
            result = leon_click(target, move=step.get('move'), timeout=timeout or _LEON_WAIT_SECONDS,
                                _next_control=next_control)
            if result.get('new_tabs'):
                if index + 1 != len(steps):
                    raise BrowserWorkflowError('tab_changed', 'A new tab opened. Inspect it before continuing.')
                return result
            page = result['observation']
            # A changed page alone cannot authorize further clicks.
            if index + 1 < len(steps) and not (result.get('state_changed') or result.get('movement_verified')):
                raise BrowserWorkflowError('check_effect', 'Check the click outcome before continuing.', page)
        else:
            operations[op](target, step['value'], _next_control=next_control)
            page = _LEON_ACTIONS[-1].pop('observation', None)
            if not page:
                page = leon_observe(limit=_LEON_MAX_ITEMS)
        if page.get('dialog') or page.get('ready') is False:
            raise BrowserWorkflowError('page_pending', 'Inspect before continuing.', page)
    return {'completed': len(steps), 'observation': page}


def _leon_act(params):
    """Keep the single-action API alongside bounded, reference-based input."""
    switch_tab(params.pop('tab_id'))
    if 'steps' in params:
        steps = params.pop('steps')
        timeout = params.pop('timeout', None)
        # Some older callers repeat the operation name beside a single step.
        # Never discard a second target, value or postcondition.
        if (isinstance(steps, list) and len(steps) == 1 and isinstance(steps[0], dict)
                and params.get('action') == steps[0].get('action')):
            params.pop('action', None)
        if params:
            raise BrowserWorkflowError('invalid_action', 'Use tab_id and steps only, with an optional timeout.')
        return _leon_steps(steps, timeout)
    operation = {'click': leon_click, 'fill': leon_fill, 'select': leon_select, 'download': leon_download}
    if params.get('action') not in operation or not isinstance(params.get('target'), dict):
        raise ValueError('Supply steps, or an action and target.')
    # A selector alone can point at an unrelated document after navigation.
    # A legacy request has no ref, so require one unambiguous observed identity.
    selector = params['target'].get('selector')
    _, hints = _leon_ref_hints()
    known = [ref for ref, candidate in hints.items() if candidate == selector]
    page = _leon_snapshot(selector, 0, 2) if selector and len(known) == 1 else None
    if not page or page.get('total') != 1 or page['items'][0]['ref'] != known[0]:
        raise BrowserWorkflowError('stale_target', 'Inspect the page and use steps with a current ref.', page)
    return operation[params.pop('action')](**params)


@_leon_operation('upload')
def leon_upload(target, paths):
    """Set an observed file input once. Selection alone cannot establish server acceptance."""
    if not isinstance(paths, list) or not paths or any(
            not isinstance(path, str) or not Path(path).is_absolute() or not Path(path).is_file() for path in paths):
        raise BrowserWorkflowError('invalid_files', 'Supply existing absolute file paths on the browser device.')
    resolved = _leon_target(target)
    expected = [[Path(path).name, Path(path).stat().st_size] for path in paths]
    if not _read_control(resolved, f"return e?.matches('input[type=file]:enabled') && (e.multiple || {len(paths)} === 1);"):
        raise BrowserWorkflowError('invalid_file_input', 'Inspect an enabled file input accepting this file count.')
    # A change handler may upload immediately and replace the input. Never
    # issue a second upload just because the original field is now missing.
    _LEON_ACTIONS[-1]['effect'] = 'unverifiable'
    _leon_save_actions()
    if control := resolved.get('native'):
        # The upstream upload helper routes numeric node IDs through the
        # active CDP session. Keep the binding local to this single call.
        global _LEON_SESSION_ID
        original = _LEON_SESSION_ID
        with control.binding() as session:
            try:
                _LEON_SESSION_ID = session or original
                upload_file(control.node, paths)
            finally:
                _LEON_SESSION_ID = original
    else:
        upload_file(resolved['selector'], paths)
    files = _read_control(resolved, "return Array.from(e?.files || [], f => [f.name, f.size]);")
    return {'completed': 1, 'selection_verified': files == expected, 'observation': leon_observe()}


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
    frame_id = target.path[-1][1] if getattr(target, 'path', None) else cdp('Page.getFrameTree')['frameTree']['frame']['id']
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
        if name == 'export_pdf':
            return _leon_export_pdf(**parameters)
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
        if _LEON_FUNCTION == 'act':
            result['completed'] = sum(action['success'] for action in _LEON_ACTIONS)
            if hasattr(error, 'remaining'):
                result['remaining'] = error.remaining
                if _LEON_ACTIONS:
                    failed = _LEON_ACTIONS[-1]
                    if not failed['success']:
                        result['error_code'] = failed['error_code']
                        result['failed_effect'] = failed['effect']
                    result['message'] = (f"Completed: {result['completed']}. Unsent: {error.remaining}. "
                                         "Verify uncertain effects before continuing. Do not replay completed inputs. "
                                         + result['message'])
            # A failed batch preflight did not dispatch anything. Never infer
            # this from the last step if earlier steps may have changed the UI.
            if not _LEON_ACTIONS and isinstance(error, (BrowserWorkflowError, ValueError)):
                result['effect'] = 'not_sent'
                if isinstance(error, ValueError):
                    result['error_code'] = 'invalid_action'
        if observation := getattr(error, 'observation', None):
            result['observation'] = observation
        print(json.dumps(result))
        raise SystemExit(1)
    else:
        # A script can change the page again after its last helper. Read only
        # the final active target, never reuse an intermediate action snapshot.
        if _LEON_FUNCTION == 'run' and _LEON_ACTIONS and all(action['success'] for action in _LEON_ACTIONS):
            last = _LEON_ACTIONS[-1]
            if last['action'] != 'download' and last['tab_id'] == _LEON_TARGET_ID:
                try:
                    page = _leon_snapshot(_LEON_CONTROLS, 0, _LEON_DEFAULT_ITEMS)
                    if page.get('tab_id') == last['tab_id']:
                        last['observation'] = page
                except Exception:
                    # Never retry an input merely because its page navigated.
                    pass
    finally:
        _leon_flush_input_activity()
        _leon_save_actions()
