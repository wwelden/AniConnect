# Releasing AniConnect

## Rehearse without publishing

Choose **Actions → Release → Run workflow** on the intended branch. Manual runs only verify and upload a GitHub Actions artifact. Pull requests and ordinary pushes cannot publish. To rehearse locally with Bun, Node, npm and the [MCP publisher](https://github.com/modelcontextprotocol/registry/releases/tag/v1.8.26) on PATH, run from the repository root.

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run smoke:package --save
npm publish "./aniconnect-$(node -p 'require("./package.json").version').tgz" --access public --dry-run
mcp-publisher validate
```

The smoke test installs the tarball in an empty directory, checks the 13 tools, and makes a list query against a fake AniList. The dry run does not check publication rights or reserve the name. The workflow checks the publisher archive against a pinned SHA-256 digest. Update that digest and the download URL together.

## Prepare a public release

1. Confirm the npm package name is still available or owned by the intended publisher. Check the GitHub repository owner matches the namespace in `server.json`.
2. Update the version in `package.json` and both version fields in `server.json`. Update the changelog. Before packaging the first public release, replace the unpublished warning in the README with verified installation instructions for that version.
3. Prefer [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) with GitHub Actions, repository `wwelden/AniConnect` and workflow `release.yml`. If the first publication needs a token, configure a short-lived npm publishing credential as the GitHub Actions secret `NPM_TOKEN`. Remove the secret after switching to trusted publishing. The [MCP Registry workflow](https://modelcontextprotocol.io/registry/github-actions) uses GitHub OIDC.
4. Run the rehearsal and review its artifact. Create a tag named `v` followed by the exact version on the reviewed master commit. Publishing a **non-prerelease GitHub Release** for that tag starts public distribution. A draft does nothing. A published prerelease only verifies.

## Verify or recover

The publish job uploads the tested tarball to npm. It then downloads the exact published version, compares its bytes with the tested file, and repeats the installation and MCP smoke test before submitting the registry listing. Check the [npm listing](https://www.npmjs.com/package/aniconnect) and [MCP listing](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.wwelden%2Faniconnect/versions/latest) for the expected version.

If npm succeeds but the next step fails, rerun the failed job with the original artifact. A matching existing version skips the upload. A different tarball stops the release before the MCP submission. Investigate any mismatch and use a new version for changed contents. If the registry submission result is unclear, check the listing before retrying.
