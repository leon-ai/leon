from bridges.python.src.sdk.leon import leon
from bridges.python.src.sdk.types import ActionParams
from bridges.python.src.sdk.network import Network
from bridges.python.src.sdk.settings import Settings

from typing import Union, Literal


def normalize_domain(domain: str) -> str:
    """Strip the URL scheme and trailing slash to keep only the domain name"""
    normalized_domain = domain.lower().strip()
    normalized_domain = normalized_domain.replace('https://', '').replace('http://', '')
    return normalized_domain.rstrip('/')


def resolve_domain(domain: str, popular_websites: dict[str, str]) -> str:
    """Map a popular website name to its domain, keep domain names untouched"""
    normalized_domain = normalize_domain(domain)

    if '.' in normalized_domain:
        return normalized_domain

    return popular_websites.get(normalized_domain, normalized_domain)


def run(params: ActionParams) -> None:
    """Check if a website is down or not"""

    domains: list[str] = []
    action_arguments = params.get('action_arguments', {})
    domain = action_arguments.get('domain')
    if isinstance(domain, str) and len(domain) > 0:
        popular_websites: dict[str, str] = Settings().get().get('popular_websites', {})
        domains.append(resolve_domain(domain, popular_websites))

    if len(domains) == 0:
        leon.answer({
            'key': 'invalid_domain_name',
            'data': {
                'website_name': 'this domain'
            }
        })
        return

    network = Network()

    for domain in domains:
        state: Union[Literal['up'], Literal['down']] = 'up'
        website_name = domain.split('.')[0].title()

        leon.answer({
            'key': 'checking',
            'data': {
                'website_name': website_name
            }
        })

        try:
            network.request({
                'url': 'https://' + domain,
                'method': 'GET'
            })
            state = 'up'
        except Exception as e:
            if network.is_network_error(e):
                state = 'down'
            else:
                leon.answer({
                    'key': 'errors',
                    'data': {
                        'website_name': website_name
                    }
                })
                continue

        leon.answer({
            'key': state,
            'data': {
                'website_name': website_name
            }
        })
