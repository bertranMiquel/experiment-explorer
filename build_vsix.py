#!/usr/bin/env python3
"""Build the extension-only VSIX using the Python standard library."""
import json
from pathlib import Path
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent
RUNTIME_FILES = (
    'package.json', 'extension.js', 'brief.js', 'authoring.js', 'launcher.js',
    'scanner.py', 'workflow_trace.py', 'python_outputs.py', 'README.md',
    'LICENSE', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md',
    'media/app.js', 'media/visibility.js', 'media/workflow.js', 'media/canvas.js',
    'media/organization.js', 'media/descriptions.js', 'media/outputs.js',
    'media/comparison.js', 'media/coverage.js', 'media/launch_links.js',
    'media/outputs.css', 'media/style.css', 'media/experiments.svg',
    'media/search.js', 'media/searchbar.js', 'media/searchbar.css',
    'media/ordering.js', 'media/related.js', 'media/current.js',
)


def build():
    package = json.loads((ROOT / 'package.json').read_text())
    values = {key: escape(str(value), {'"': '&quot;'}) for key, value in package.items()
              if isinstance(value, (str, int))}
    values['engine'] = escape(package['engines']['vscode'], {'"': '&quot;'})
    values['categories'] = escape(','.join(package['categories']))
    values['keywords'] = escape(','.join(package.get('keywords', [])))
    manifest = '''<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
 <Metadata>
  <Identity Language="en-US" Id="{name}" Version="{version}" Publisher="{publisher}"/>
  <DisplayName>{displayName}</DisplayName>
  <Description xml:space="preserve">{description}</Description>
  <Categories>{categories}</Categories><Tags>{keywords}</Tags>
  <Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="{engine}"/>
  <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace"/>
  <Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true"/></Properties>
 </Metadata>
 <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
 <Dependencies/>
 <Assets>
  <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
  <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
  <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true"/>
  <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true"/>
 </Assets>
</PackageManifest>'''.format(**values)
    types = '''<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
 <Default Extension="json" ContentType="application/json"/>
 <Default Extension="js" ContentType="application/javascript"/>
 <Default Extension="py" ContentType="text/plain"/>
 <Default Extension="md" ContentType="text/markdown"/>
 <Default Extension="css" ContentType="text/css"/>
 <Default Extension="svg" ContentType="image/svg+xml"/>
 <Default Extension="vsixmanifest" ContentType="text/xml"/>
 <Override PartName="/extension/LICENSE" ContentType="text/plain"/>
</Types>'''
    filename = ROOT / ('experiment-explorer-%s.vsix' % package['version'])
    payload = {'[Content_Types].xml': types.encode(), 'extension.vsixmanifest': manifest.encode()}
    for relative in RUNTIME_FILES:
        path = ROOT / relative
        if not path.is_file() or path.is_symlink() or ROOT not in path.resolve().parents:
            raise ValueError('Missing or unsafe package source: ' + relative)
        payload['extension/' + relative] = path.read_bytes()
    with ZipFile(filename, 'w', ZIP_DEFLATED) as archive:
        for name, content in payload.items():
            # Fixed metadata makes repeated builds byte-identical and avoids
            # publishing local filesystem timestamps and permissions.
            entry = ZipInfo(name, (2020, 1, 1, 0, 0, 0))
            entry.compress_type = ZIP_DEFLATED
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, content)
    return filename


if __name__ == '__main__':
    print(build())
