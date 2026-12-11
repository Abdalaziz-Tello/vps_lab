// nginx 1.24 directive table (contexts, argument counts) and built-in variables, used by nginx-conf.ts.
// ---------- directive table ----------

// Context letters: M main, E events, H http, S server, L location, I if-in-location, J if-in-server,
// U upstream, X limit_except, * any.
export type CtxKind = 'main' | 'events' | 'http' | 'server' | 'location' | 'lif' | 'sif' | 'upstream' | 'lmt' | 'types' | 'map';
const LETTER: Record<string, CtxKind> = { M: 'main', E: 'events', H: 'http', S: 'server', L: 'location', I: 'lif', J: 'sif', U: 'upstream', X: 'lmt' };
/** '0'..'7' digits = allowed counts, '1+' / '2+' = at least, 'flag' = on|off, 'any'. */
export interface Def { ctx: Set<CtxKind> | 'any'; args: string; block: boolean; dup?: boolean; check?: 'size' | 'time' }

export const TABLE = new Map<string, Def[]>();
function d(names: string, ctx: string, args: string, o: { block?: boolean; dup?: boolean; check?: 'size' | 'time' } = {}): void {
  const set = ctx === '*' ? 'any' as const : new Set([...ctx].map((c) => LETTER[c]));
  for (const n of names.split(/\s+/).filter(Boolean)) {
    const list = TABLE.get(n) ?? [];
    list.push({ ctx: set, args, block: !!o.block, dup: o.dup, check: o.check });
    TABLE.set(n, list);
  }
}

// core / main
d('user', 'M', '12', { dup: true });
d('worker_processes pid lock_file working_directory worker_rlimit_core worker_priority timer_resolution worker_shutdown_timeout', 'M', '1', { dup: true });
d('worker_rlimit_nofile env load_module debug_points', 'M', '1');
d('daemon master_process pcre_jit', 'M', 'flag', { dup: true });
d('worker_cpu_affinity', 'M', '1+');
d('thread_pool', 'M', '23');
d('error_log', 'MHSL', '1+');
d('include', '*', '1');
d('events http', 'M', '0', { block: true, dup: true });
// events
d('worker_connections use accept_mutex_delay debug_connection worker_aio_requests', 'E', '1', { dup: true });
d('multi_accept accept_mutex', 'E', 'flag', { dup: true });
// http core
d('server', 'H', '0', { block: true });
d('server', 'U', '1+');
d('listen server_name', 'S', '1+');
d('root', 'HSLI', '1');
d('alias', 'L', '1');
d('index', 'HSL', '1+');
d('location', 'SL', '12', { block: true });
d('try_files', 'SL', '2+', { dup: true });
d('types', 'HSL', '0', { block: true });
d('default_type types_hash_max_size types_hash_bucket_size server_tokens if_modified_since satisfy aio directio max_ranges', 'HSL', '1', { dup: true });
d('server_names_hash_bucket_size server_names_hash_max_size variables_hash_max_size variables_hash_bucket_size map_hash_bucket_size map_hash_max_size', 'H', '1', { dup: true });
d('sendfile', 'HSLI', 'flag', { dup: true });
d('tcp_nopush tcp_nodelay server_name_in_redirect port_in_redirect absolute_redirect log_not_found log_subrequest recursive_error_pages chunked_transfer_encoding etag msie_padding msie_refresh reset_timedout_connection open_file_cache_errors', 'HSL', 'flag', { dup: true });
d('merge_slashes underscores_in_headers ignore_invalid_headers', 'HS', 'flag', { dup: true });
d('keepalive_timeout', 'HSL', '12', { dup: true, check: 'time' });
d('keepalive_requests keepalive_time', 'HSL', '1', { dup: true });
d('keepalive_requests keepalive_time keepalive_timeout keepalive', 'U', '1', { dup: true });
d('keepalive_disable disable_symlinks open_file_cache', 'HSL', '12');
d('client_max_body_size client_body_buffer_size sendfile_max_chunk subrequest_output_buffer_size postpone_output send_lowat read_ahead', 'HSL', '1', { dup: true, check: 'size' });
d('client_body_timeout send_timeout lingering_time lingering_timeout resolver_timeout open_file_cache_valid auth_delay', 'HSL', '1', { dup: true, check: 'time' });
d('lingering_close open_file_cache_min_uses client_body_in_file_only', 'HSL', '1', { dup: true });
d('client_body_temp_path open_log_file_cache', 'HSL', '1234');
d('client_header_timeout', 'HS', '1', { dup: true, check: 'time' });
d('client_header_buffer_size', 'HS', '1', { dup: true, check: 'size' });
d('large_client_header_buffers', 'HS', '2', { dup: true });
d('output_buffers', 'HSL', '2', { dup: true });
d('resolver', 'HSL', '1+');
d('error_page', 'HSLI', '2+');
d('internal', 'L', '0');
d('limit_except', 'L', '1+', { block: true });
d('limit_rate limit_rate_after', 'HSLI', '1', { dup: true });
d('access_log', 'HSLIX', '1+');
d('log_format', 'H', '2+');
// rewrite
d('return', 'SLIJ', '12');
d('rewrite', 'SLIJ', '23');
d('break', 'SLIJ', '0');
d('set', 'SLIJ', '2');
d('if', 'SL', '1+', { block: true });
d('rewrite_log uninitialized_variable_warn', 'HSLIJ', 'flag', { dup: true });
// proxy
d('proxy_pass', 'LIX', '1', { dup: true });
d('proxy_set_header proxy_buffers', 'HSL', '2');
d('proxy_http_version proxy_buffer_size proxy_busy_buffers_size proxy_cache proxy_cache_key proxy_set_body proxy_ssl_name proxy_next_upstream_tries proxy_max_temp_file_size proxy_temp_file_write_size proxy_headers_hash_max_size proxy_headers_hash_bucket_size proxy_method proxy_store proxy_cache_lock_timeout proxy_cache_min_uses proxy_ssl_trusted_certificate proxy_ssl_certificate proxy_ssl_certificate_key proxy_ssl_verify_depth', 'HSL', '1', { dup: true });
d('proxy_read_timeout proxy_connect_timeout proxy_send_timeout proxy_next_upstream_timeout', 'HSL', '1', { dup: true, check: 'time' });
d('proxy_hide_header proxy_pass_header', 'HSL', '1');
d('proxy_redirect proxy_cookie_path proxy_cookie_domain proxy_bind', 'HSL', '12');
d('proxy_buffering proxy_request_buffering proxy_intercept_errors proxy_pass_request_body proxy_pass_request_headers proxy_ssl_server_name proxy_ssl_verify proxy_cache_lock proxy_cache_revalidate proxy_ignore_client_abort proxy_socket_keepalive proxy_ssl_session_reuse', 'HSL', 'flag', { dup: true });
d('proxy_cache_bypass proxy_no_cache proxy_cache_use_stale proxy_cache_valid proxy_ignore_headers proxy_next_upstream proxy_ssl_protocols proxy_cache_methods', 'HSL', '1+');
d('proxy_cache_path fastcgi_cache_path uwsgi_cache_path scgi_cache_path', 'H', '2+');
d('proxy_temp_path fastcgi_temp_path uwsgi_temp_path scgi_temp_path', 'HSL', '1234');
// fastcgi / uwsgi / scgi / grpc / memcached
d('fastcgi_pass uwsgi_pass scgi_pass grpc_pass memcached_pass', 'LI', '1', { dup: true });
d('fastcgi_param uwsgi_param scgi_param', 'HSL', '23');
d('fastcgi_index fastcgi_buffer_size fastcgi_busy_buffers_size fastcgi_cache fastcgi_cache_key fastcgi_max_temp_file_size uwsgi_buffer_size scgi_buffer_size memcached_buffer_size', 'HSL', '1', { dup: true });
d('fastcgi_read_timeout fastcgi_send_timeout fastcgi_connect_timeout uwsgi_read_timeout uwsgi_send_timeout uwsgi_connect_timeout scgi_read_timeout scgi_send_timeout scgi_connect_timeout grpc_read_timeout grpc_send_timeout grpc_connect_timeout memcached_read_timeout memcached_send_timeout memcached_connect_timeout', 'HSL', '1', { dup: true, check: 'time' });
d('fastcgi_split_path_info', 'L', '1', { dup: true });
d('fastcgi_buffers uwsgi_buffers scgi_buffers grpc_set_header', 'HSL', '2');
d('fastcgi_hide_header fastcgi_pass_header uwsgi_hide_header grpc_hide_header', 'HSL', '1');
d('fastcgi_intercept_errors fastcgi_keep_conn fastcgi_buffering fastcgi_request_buffering fastcgi_pass_request_body fastcgi_pass_request_headers uwsgi_intercept_errors uwsgi_buffering grpc_intercept_errors', 'HSL', 'flag', { dup: true });
d('fastcgi_cache_valid fastcgi_cache_bypass fastcgi_no_cache fastcgi_cache_use_stale fastcgi_next_upstream fastcgi_ignore_headers uwsgi_next_upstream grpc_next_upstream', 'HSL', '1+');
// gzip
d('gzip', 'HSLI', 'flag', { dup: true });
d('gzip_vary gunzip', 'HSL', 'flag', { dup: true });
d('gzip_proxied gzip_types gzip_disable', 'HSL', '1+');
d('gzip_comp_level gzip_http_version gzip_static', 'HSL', '1', { dup: true });
d('gzip_min_length', 'HSL', '1', { dup: true, check: 'size' });
d('gzip_buffers gunzip_buffers', 'HSL', '2', { dup: true });
// headers
d('add_header add_trailer', 'HSLI', '23');
d('expires', 'HSLI', '12', { dup: true });
// ssl
d('ssl', 'HS', 'flag', { dup: true });
d('ssl_certificate ssl_certificate_key ssl_password_file', 'HS', '1');
d('ssl_dhparam ssl_ecdh_curve ssl_ciphers ssl_session_timeout ssl_session_ticket_key ssl_trusted_certificate ssl_client_certificate ssl_verify_client ssl_verify_depth ssl_buffer_size ssl_stapling_file ssl_stapling_responder ssl_crl ssl_ocsp ssl_ocsp_responder ssl_ocsp_cache', 'HS', '1', { dup: true });
d('ssl_protocols', 'HS', '1+', { dup: true });
d('ssl_session_cache', 'HS', '12', { dup: true });
d('ssl_prefer_server_ciphers ssl_session_tickets ssl_stapling ssl_stapling_verify ssl_early_data ssl_reject_handshake', 'HS', 'flag', { dup: true });
d('ssl_conf_command', 'HS', '2');
// http2 module (1.24: no `http2` directive, that came with 1.25.1)
d('http2_max_concurrent_streams http2_body_preread_size http2_idle_timeout http2_recv_timeout http2_max_requests http2_max_field_size http2_max_header_size', 'HS', '1', { dup: true });
d('http2_chunk_size http2_push', 'HSL', '1');
d('http2_push_preload', 'HSL', 'flag', { dup: true });
d('http2_recv_buffer_size', 'H', '1', { dup: true });
// autoindex, access, auth
d('autoindex autoindex_exact_size autoindex_localtime', 'HSL', 'flag', { dup: true });
d('autoindex_format', 'HSL', '1', { dup: true });
d('allow deny', 'HSLX', '1');
d('auth_basic auth_basic_user_file', 'HSLX', '1', { dup: true });
d('auth_request', 'SL', '1', { dup: true });
d('auth_request_set', 'SL', '2');
// limits
d('limit_req_zone', 'H', '3');
d('limit_req', 'HSL', '123');
d('limit_req_status limit_req_log_level limit_conn_status limit_conn_log_level', 'HSL', '1', { dup: true });
d('limit_req_dry_run limit_conn_dry_run', 'HSL', 'flag', { dup: true });
d('limit_conn_zone', 'H', '2');
d('limit_conn', 'HSL', '2');
// charset, map, geo, split_clients
d('charset source_charset', 'HSLI', '1', { dup: true });
d('override_charset', 'HSLI', 'flag', { dup: true });
d('charset_types', 'HSL', '1+');
d('charset_map', 'H', '2', { block: true });
d('map', 'H', '2', { block: true });
d('geo', 'H', '12', { block: true });
d('split_clients', 'H', '2', { block: true });
// upstream
d('upstream', 'H', '1', { block: true });
d('least_conn ip_hash', 'U', '0');
d('hash zone', 'U', '12');
d('random', 'U', '012');
// realip, ssi, sub, misc modules in Ubuntu's build
d('real_ip_header', 'HSL', '1', { dup: true });
d('set_real_ip_from', 'HSL', '1');
d('real_ip_recursive', 'HSL', 'flag', { dup: true });
d('ssi', 'HSLI', 'flag', { dup: true });
d('ssi_silent_errors sub_filter_once sub_filter_last_modified mirror_request_body create_full_put_path', 'HSL', 'flag', { dup: true });
d('ssi_types sub_filter_types dav_methods', 'HSL', '1+');
d('sub_filter', 'HSL', '2');
d('add_before_body add_after_body mirror slice', 'HSL', '1');
d('dav_access', 'HSL', '123');
d('stub_status', 'SL', '01');
d('mp4 flv empty_gif', 'L', '0');
d('random_index', 'L', 'flag', { dup: true });
d('valid_referers', 'SL', '1+');
d('secure_link secure_link_md5 secure_link_secret', 'SL', '1');
// pools, extra proxy/fastcgi cache knobs
d('connection_pool_size request_pool_size', 'HS', '1', { dup: true, check: 'size' });
d('client_body_in_single_buffer proxy_cache_background_update proxy_cache_convert_head fastcgi_cache_lock', 'HSL', 'flag', { dup: true });
d('proxy_limit_rate', 'HSL', '1', { dup: true, check: 'size' });
d('proxy_cache_lock_age', 'HSL', '1', { dup: true, check: 'time' });
d('proxy_ssl_ciphers', 'HSL', '1', { dup: true });
d('proxy_store_access', 'HSL', '123', { dup: true });
d('proxy_ssl_conf_command', 'HSL', '2');
d('fastcgi_cache_methods', 'HSL', '1+');

// ---------- variables ----------

export const KNOWN_VARS = new Set(`args binary_remote_addr body_bytes_sent bytes_sent connection connection_requests connection_time
content_length content_type document_root document_uri host hostname https is_args limit_rate msec nginx_version pid pipe
proxy_protocol_addr proxy_protocol_port proxy_protocol_server_addr proxy_protocol_server_port query_string realpath_root
remote_addr remote_port remote_user request request_body request_body_file request_completion request_filename request_id
request_length request_method request_time request_uri scheme server_addr server_name server_port server_protocol status
tcpinfo_rtt tcpinfo_rttvar tcpinfo_snd_cwnd tcpinfo_rcv_space time_iso8601 time_local uri date_local date_gmt
proxy_host proxy_port proxy_add_x_forwarded_for proxy_internal_body_length proxy_internal_chunked
upstream_addr upstream_status upstream_response_time upstream_connect_time upstream_header_time upstream_response_length
upstream_bytes_received upstream_bytes_sent upstream_cache_status upstream_queue_time
fastcgi_script_name fastcgi_path_info uwsgi_script_name gzip_ratio http2 realip_remote_addr realip_remote_port
ssl_protocol ssl_cipher ssl_ciphers ssl_curve ssl_curves ssl_server_name ssl_session_id ssl_session_reused ssl_early_data
ssl_client_cert ssl_client_raw_cert ssl_client_escaped_cert ssl_client_verify ssl_client_s_dn ssl_client_i_dn
ssl_client_s_dn_legacy ssl_client_i_dn_legacy ssl_client_fingerprint ssl_client_serial ssl_client_v_start ssl_client_v_end
ssl_client_v_remain ssl_alpn_protocol invalid_referer limit_req_status limit_conn_status connections_active
connections_reading connections_writing connections_waiting secure_link secure_link_expires msie modern_browser ancient_browser
sent_http_content_type`.split(/\s+/).filter(Boolean));
export const VAR_PREFIXES = ['http_', 'sent_http_', 'sent_trailer_', 'cookie_', 'arg_', 'upstream_http_', 'upstream_cookie_', 'upstream_trailer_'];

/** `$name` / `${name}` occurrences (captures like `$1` excluded). */
export function varsIn(s: string): string[] {
  const out: string[] = [];
  const re = /\$(?:\{([A-Za-z0-9_]+)\}|([A-Za-z0-9_]+))/g;
  let mm: RegExpExecArray | null;
  while ((mm = re.exec(s))) {
    const n = mm[1] ?? mm[2];
    if (!/^\d+$/.test(n)) out.push(n);
  }
  return out;
}
