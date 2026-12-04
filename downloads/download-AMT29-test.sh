#!/usr/bin/env bash
# Download ten public AMT29 DNA samples without overwriting existing data.
# Each filename matches the preloaded sample sheet and the pipeline's R1/R2 suffixes.
set -euo pipefail

destination="${1:-AMT29-test-data}"
manifest_source="${2:-https://www.nathanlrwilliams.com/UniCon-IGS/data/AMT29-test-downloads.tsv}"

command -v curl >/dev/null || { echo "curl is required." >&2; exit 1; }
if command -v md5sum >/dev/null; then
    checksum() { md5sum "$1" | awk '{print $1}'; }
elif command -v md5 >/dev/null; then
    # macOS supplies md5 rather than the Linux md5sum command.
    checksum() { md5 -q "$1"; }
else
    echo "Install md5sum (Linux) or use the built-in md5 command (macOS)." >&2
    exit 1
fi

# Download one file with retries and a restricted public-ENA fallback.
download_file() {
    local source_url="$1" target="$2" kind="$3" # URL, destination and file type.
    local http_status status # Retain HTTP and curl error codes.
    local -a options=( # Share these settings across download attempts.
        --fail # Reject HTTP error pages rather than saving them as data.
        --location # Follow redirects allowed by the restriction below.
        --proto-redir '=https' # Never follow redirects to unencrypted HTTP.
        --retry 5 # Retain curl's native transient-error retry handling.
        --retry-connrefused # Also retry temporarily refused connections.
        --retry-max-time 60 # Limit the time budget for starting new retries.
        --connect-timeout 15 # Limit connection setup, including TLS.
        --speed-limit 1024 # Define a slow transfer as below 1 KiB/second.
        --speed-time 60 # Abort if that low speed persists for 60 seconds.
        --write-out '%{http_code}' # Capture the final HTTP response code.
        --output "$target" # Write to the existing temporary destination.
    )
    if [[ "$kind" == fastq ]]; then # Resume FASTQs, but fetch manifests afresh.
        options+=(--continue-at -) # Continue from the partial file's size.
    fi

    # Identify the requested file and URL.
    printf 'Downloading: %s\nURL: %s\n' "$target" "$source_url" >&2
    if http_status="$(curl "${options[@]}" --proto '=https' "$source_url")"; then
        return 0 # Leave FASTQ checksum verification to the existing code.
    else
        status=$? # Preserve curl's failure code.
    fi

    # Curl's normal retry policy does not include HTTP 403.
    if [[ "$status" -eq 22 && "$http_status" == 403 ]]; then
        printf '%s\n' 'HTTP 403: retrying once over HTTPS in 5 seconds.' >&2
        sleep 5 # Pause rather than repeatedly hammering the server.
        if http_status="$(curl "${options[@]}" --proto '=https' "$source_url")"; then
            return 0 # Continue only after a successful transfer.
        else
            status=$? # Retain the second attempt's error.
        fi
    fi

    # Only public FASTQs on this exact ENA host/path qualify for HTTP fallback.
    if [[ "$kind" == fastq &&
          "$source_url" == https://ftp.sra.ebi.ac.uk/vol1/fastq/* ]]; then
        case "$status:$http_status" in
            7:*|28:*|22:403) # Connection failure, timeout or HTTP 403 only.
                source_url="http://${source_url#https://}" # Keep host/path unchanged.
                printf '%s\n' 'Trying public ENA HTTP access (unencrypted); MD5 verification remains required.' >&2
                printf 'URL: %s\n' "$source_url" >&2 # Report the fallback explicitly.
                if http_status="$(curl "${options[@]}" --proto '=http,https' "$source_url")"; then
                    return 0 # The existing MD5 check still controls acceptance.
                else
                    status=$? # Preserve the final failure.
                fi
                ;;
        esac
    fi

    # Stop clearly without deleting completed files or the partial download.
    printf 'Download failed: curl=%s, HTTP=%s\n' "$status" "${http_status:-000}" >&2
    printf 'File: %s\nURL: %s\n' "$target" "$source_url" >&2
    return "$status" # Prevent the script from reporting false success.
}

mkdir -p "$destination"
manifest="$(mktemp "${TMPDIR:-/tmp}/unicon-amt29-manifest.XXXXXX")"
# Remove only this script's temporary manifest, never the downloaded data.
trap 'rm -f "$manifest"' EXIT
if [[ -f "$manifest_source" ]]; then
    cp "$manifest_source" "$manifest"
else
    # Download the manifest over HTTPS only; never allow HTTP fallback here.
    download_file "$manifest_source" "$manifest" manifest
fi

completed=0
while IFS=$'\t' read -r filename url expected_md5 bytes run || [[ -n "$filename" ]]; do
    [[ "$filename" == "filename" || -z "$filename" ]] && continue
    # Restrict manifest destinations to the expected sample filenames.
    if [[ ! "$filename" =~ ^AMT29_[0-9][0-9]\.R[12]\.fastq\.gz$ ]] \
        || [[ ! "$expected_md5" =~ ^[a-f0-9]{32}$ ]]; then
        echo "Invalid manifest record: $filename" >&2
        exit 1
    fi
    output="$destination/$filename"
    partial="$output.part"
    if [[ -e "$output" ]]; then
        if [[ "$(checksum "$output")" != "$expected_md5" ]]; then
            echo "Existing file has the wrong checksum; refusing to overwrite: $output" >&2
            exit 1
        fi
        echo "Reusing verified file: $output"
    else
        # A verified partial may already be complete after an interrupted rename.
        if [[ ! -f "$partial" ]] || [[ "$(checksum "$partial")" != "$expected_md5" ]]; then
            echo "Downloading $filename ($run; $bytes compressed bytes)"
            # Retry/resume this FASTQ; the existing MD5 check below is unchanged.
            download_file "$url" "$partial" fastq
        fi
        if [[ "$(checksum "$partial")" != "$expected_md5" ]]; then
            echo "Checksum failed: $partial. The partial file was kept for inspection." >&2
            exit 1
        fi
        mv "$partial" "$output"
    fi
    completed=$((completed + 1))
done < "$manifest"

if [[ "$completed" -eq 0 ]]; then
    echo "The manifest did not contain any FASTQ files." >&2
    exit 1
fi
echo "Verified $completed FASTQ files in: $(cd "$destination" && pwd)"
echo "Use that directory as rawdatadir; keep .R1.fastq.gz and .R2.fastq.gz as the suffixes."
