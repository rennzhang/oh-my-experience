# OME Language Policy

## Rule

This library is self-use. Model-facing OME prose is Chinese: the hook frame, the
low-confidence menu, and every field label. Do not maintain a parallel English
frame; bilingual support is deferred until external users exist.

## Framework Surfaces

Chinese:

- hook additional-context frame and field labels (`摘要`, `适用`, `不适用`,
  `完整规则`, `采用后链接`)
- low-confidence menu header and descriptions
- baseline framing

English is still fine for:

- code identifiers, JSON field names, and machine contracts
- CLI command names and flags
- historical documentation that is not injected into a prompt

## Card Content

Card content defaults to Chinese. Use English when the source wording is
English-only or the technical term is clearer in English. Do not translate card
content in the hook hot path.

Choose the language by future recall fit:

- Chinese user/source wording -> Chinese card.
- English-only source wording -> English card is acceptable.
- Mixed source -> choose the language the user is likely to use next time.

If source material is in another language, preserve original wording as evidence
when useful, but write the card in Chinese (or English when unavoidable).

## Agent Output

The injected prompt is Chinese. Agents answer in the user's language; OME does
not restate a response-language rule in the hook.

Disclosure semantics stay stable: list only cards actually used, and link only
their `采用后链接` values.

## Do Not

- Do not add runtime language settings for hook additional context.
- Do not translate card content in the hook hot path.
- Do not keep two versions of the same frame to serve different languages.
- Do not treat English technical terms inside a Chinese card as a failure.
