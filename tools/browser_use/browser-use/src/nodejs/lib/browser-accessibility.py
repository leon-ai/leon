"""Browser Harness control discovery and hit testing across Chromium renderer boundaries."""

from contextlib import contextmanager

from browser_harness.helpers import cdp
# Use the pinned package's stateless AX primitives. Constructing AxHelpers
# would start a second consumer of our dialog and download events.
from browser_use.ax import CONTROLS, norm, prop, val


_CONTROL_ROLES = CONTROLS | {'togglebutton', 'disclosuretriangle', 'popupbutton', 'comboboxselect'}
_FRAME_ROLES = {'iframe', 'iframepresentational'}
_MAX_FRAME_DEPTH = 6
_MAX_FRAMES = 16
_DISCOVERY_ROLES = _CONTROL_ROLES | _FRAME_ROLES


@contextmanager
def _child(parent, owner):
    """Follow a frame owner from the current AX tree, never a URL match in another tab."""
    node = cdp('DOM.describeNode', parent, backendNodeId=owner, depth=0)['node']
    frame = node['frameId']
    if 'contentDocument' in node:
        yield parent, frame
        return
    # A separately rendered iframe has its own backend-node namespace.
    info = cdp('Target.getTargetInfo', targetId=frame)['targetInfo']
    if info['type'] != 'iframe' or cdp('DOM.getFrameOwner', parent, frameId=frame)['backendNodeId'] != owner:
        raise RuntimeError('Frame owner changed.')
    session = cdp('Target.attachToTarget', targetId=frame, flatten=True)['sessionId']
    try:
        yield session, frame
    finally:
        try:
            cdp('Target.detachFromTarget', sessionId=session)
        except RuntimeError:
            # Navigation can already have destroyed the attachment.
            pass


def _call(session, node, body, other=None):
    """Evaluate against one live node, including a node inside a closed shadow root."""
    obj = cdp('DOM.resolveNode', session, backendNodeId=node)['object']['objectId']
    arg = None
    try:
        if other is not None:
            arg = cdp('DOM.resolveNode', session, backendNodeId=other)['object']['objectId']
        result = cdp('Runtime.callFunctionOn', session, objectId=obj, returnByValue=True,
                     arguments=[{'objectId': arg}] if arg else [],
                     functionDeclaration='function(hit){const e=this;if(!e.isConnected)return null;' + body + '}')
        if 'exceptionDetails' in result:
            raise RuntimeError('Control read failed.')
        return result['result'].get('value')
    finally:
        if arg:
            cdp('Runtime.releaseObject', session, objectId=arg)
        cdp('Runtime.releaseObject', session, objectId=obj)


class AccessibleControl(dict):
    """Only the compact descriptor travels to the model. Routes are local to a live read."""

    def __init__(self, item, path, node):
        super().__init__(item)
        self.dom_label = item['label']
        self.dom_role = item['role']
        self.path = path
        self.node = node
        self.generation = self.pop('generation')
        self.identity = (path, node, self.generation)

    @contextmanager
    def binding(self, session=None, depth=0):
        """Revalidate every ancestor before using a node ID in its renderer."""
        if depth == len(self.path):
            yield session
            return
        owner, expected, _ = self.path[depth]
        with _child(session, owner) as (child, frame):
            if frame != expected:
                raise RuntimeError('Frame navigated.')
            with self.binding(child, depth + 1) as bound:
                yield bound

    def read(self, body):
        with self.binding() as session:
            return _call(session, self.node, body)

    def point(self):
        """Map the center to the tab and reject overlays at each renderer boundary."""
        def locate(session, depth):
            if depth == len(self.path):
                node = self.node
                cdp('DOM.scrollIntoViewIfNeeded', session, backendNodeId=node)
                quad = cdp('DOM.getBoxModel', session, backendNodeId=node)['model']['content']
                x, y = sum(quad[::2]) / 4, sum(quad[1::2]) / 4
            else:
                node, expected, _ = self.path[depth]
                cdp('DOM.scrollIntoViewIfNeeded', session, backendNodeId=node)
                with _child(session, node) as (child, frame):
                    if frame != expected:
                        raise RuntimeError('Frame changed.')
                    x, y = locate(child, depth + 1)
                    if child == session:
                        return x, y
                    # An out-of-process renderer measures CSS pixels from
                    # its own viewport. The owner quad includes CSS transforms.
                    q = cdp('DOM.getBoxModel', session, backendNodeId=node)['model']['content']
                    width, height = cdp('Runtime.evaluate', child, expression='[innerWidth,innerHeight]',
                                        returnByValue=True)['result']['value']
                    if not (0 <= x < width and 0 <= y < height):
                        raise RuntimeError('Frame target is outside its viewport.')
                    x, y = (q[0] + x / width * (q[2]-q[0]) + y / height * (q[6]-q[0]),
                            q[1] + x / width * (q[3]-q[1]) + y / height * (q[7]-q[1]))
            # Hit testing uses document coordinates. Keep the dispatch
            # point viewport-relative, including in scrolled child renderers.
            viewport = cdp('Page.getLayoutMetrics', session)['cssVisualViewport']
            hit = cdp('DOM.getNodeForLocation', session, x=round(x + viewport['pageX']),
                      y=round(y + viewport['pageY']), includeUserAgentShadowDOM=False)
            # A button may contain a label or icon. Only accept descendants
            # of the intended control, never an overlay or another frame.
            actual = hit.get('backendNodeId')
            if actual != node and (depth != len(self.path) or not actual or not _call(
                    session, node, 'return e.contains(hit);', actual)):
                raise RuntimeError('Control is covered or no longer present.')
            return x, y
        return locate(None, 0)


def _ordinary_nodes(nodes, selector):
    """Match AX nodes to the existing CSS inventory in bulk, without guessing from labels."""
    ids = [n['backendDOMNodeId'] for n in nodes if n['role']['value'].lower() in _CONTROL_ROLES]
    if not ids:
        return set()
    root = cdp('DOM.getDocument', depth=0)['root']
    regular = set(cdp('DOM.querySelectorAll', nodeId=root['nodeId'], selector=selector)['nodeIds'])
    frontend = cdp('DOM.pushNodesByBackendIdsToFrontend', backendNodeIds=ids)['nodeIds']
    return {backend for backend, local in zip(ids, frontend) if local in regular}


def _accessible_text(nodes, present, limit):
    """Keep missing static text, excluding editable subtrees and control values."""
    hidden = set()
    parts = []
    for node in nodes:
        role = node['role']['value'].lower()
        if node.get('parentId') in hidden or role in ('textbox', 'searchbox', 'spinbutton') or prop(node, 'editable'):
            hidden.add(node['nodeId'])
            continue
        if node.get('ignored') or role != 'statictext':
            continue
        value = norm(val(node.get('name')))
        if value and value not in present:
            parts.append(value[:limit])
            limit -= len(value) + 1
            if limit <= 0:
                break
    return ' '.join(parts)


def discover(controls, describe, offset, limit, label_limit, text, text_limit):
    """Page through accessible controls that the top document CSS inventory cannot reach."""
    items = []
    count = 0
    partial = False
    frames = 0
    extra_text = ''

    def visit(session, frame, path):
        nonlocal count, partial, extra_text, frames
        nodes = cdp('Accessibility.getFullAXTree', session, **({'frameId': frame} if frame else {}))['nodes']
        root_id = nodes[0].get('backendDOMNodeId') if nodes else None
        if len(extra_text) < text_limit:
            missing = _accessible_text(nodes, '' if path else text, text_limit - len(extra_text))
            if missing:
                extra_text = (extra_text + ' ' + missing).strip()
        nodes = [n for n in nodes if not n.get('ignored') and n.get('backendDOMNodeId')
                 and n['role']['value'].lower() in _DISCOVERY_ROLES]
        ordinary = _ordinary_nodes(nodes, controls) if not path else set()
        for ax in nodes:
            role = ax['role']['value'].lower()
            node = ax.get('backendDOMNodeId')
            if node in ordinary:
                continue
            try:
                if role in _FRAME_ROLES:
                    # Bound work even on pages with many embedded widgets.
                    if len(path) >= _MAX_FRAME_DEPTH or frames >= _MAX_FRAMES:
                        partial = True
                        continue
                    frames += 1
                    with _child(session, node) as (child, child_frame):
                        visit(child, child_frame, path + [(node, child_frame, root_id)])
                    continue
                # Do not resolve every remote object on long pages.
                if count >= offset + limit or count < offset:
                    count += 1
                    continue
                item = _call(session, node, describe)
                count += 1
                if not item:
                    continue
                name = norm(val(ax.get('name')))
                item = AccessibleControl(item, path, node)
                item['role'] = role
                if name and name != item['text']:
                    item['label'] = name[:label_limit]
                items.append(item)
            except (KeyError, RuntimeError):
                # Detached or inaccessible frames are incomplete evidence.
                partial = True

    try:
        visit(None, None, [])
    except (KeyError, RuntimeError):
        partial = True
    return items, count, partial, extra_text
