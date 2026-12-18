// Mirrors the function's table in packages/sdk/test/mounts-git-env.test.ts.
package mounts

import (
	"reflect"
	"sort"
	"strings"
	"testing"
)

// geKeptNames is each kept name with a value that is harmless for a command that contacts
// no remote.
var geKeptNames = map[string]string{
	"GIT_CEILING_DIRECTORIES":               "/tmp/leji-test",
	"GIT_DISCOVERY_ACROSS_FILESYSTEM":       "0",
	"GIT_EXEC_PATH":                         "/usr/libexec/git-core",
	"GIT_SSH":                               "leji-test-ssh",
	"GIT_SSH_COMMAND":                       "leji-test-ssh-command",
	"GIT_SSH_VARIANT":                       "simple",
	"GIT_ASKPASS":                           "leji-test-askpass",
	"GIT_PROXY_COMMAND":                     "leji-test-proxy-command",
	"GIT_ALLOW_PROTOCOL":                    "file:https",
	"GIT_PROTOCOL_FROM_USER":                "1",
	"GIT_SSL_NO_VERIFY":                     "",
	"GIT_SSL_CAINFO":                        "leji-test-cainfo",
	"GIT_SSL_CAPATH":                        "leji-test-capath",
	"GIT_SSL_CERT":                          "leji-test-cert",
	"GIT_SSL_KEY":                           "leji-test-key",
	"GIT_SSL_CERT_PASSWORD_PROTECTED":       "0",
	"GIT_SSL_CERT_TYPE":                     "PEM",
	"GIT_SSL_KEY_TYPE":                      "PEM",
	"GIT_SSL_VERSION":                       "tlsv1.2",
	"GIT_SSL_CIPHER_LIST":                   "leji-test-ciphers",
	"GIT_HTTP_PROXY_AUTHMETHOD":             "anyauth",
	"GIT_PROXY_SSL_CAINFO":                  "leji-test-proxy-cainfo",
	"GIT_PROXY_SSL_CERT":                    "leji-test-proxy-cert",
	"GIT_PROXY_SSL_KEY":                     "leji-test-proxy-key",
	"GIT_PROXY_SSL_CERT_PASSWORD_PROTECTED": "0",
	"GIT_HTTP_USER_AGENT":                   "leji-test-agent",
	"GIT_HTTP_LOW_SPEED_LIMIT":              "1",
	"GIT_HTTP_LOW_SPEED_TIME":               "60",
	"GIT_HTTP_MAX_REQUESTS":                 "2",
	"GIT_HTTP_KEEPALIVE_IDLE":               "30",
	"GIT_HTTP_KEEPALIVE_INTERVAL":           "5",
	"GIT_HTTP_KEEPALIVE_COUNT":              "3",
	"GIT_HTTP_RETRY_AFTER":                  "1",
	"GIT_HTTP_MAX_RETRIES":                  "1",
	"GIT_HTTP_MAX_RETRY_TIME":               "10",
	"GIT_CURL_FTP_NO_EPSV":                  "0",
	"GIT_CONFIG_GLOBAL":                     "/tmp/leji-test/empty.gitconfig",
	"GIT_CONFIG_SYSTEM":                     "/tmp/leji-test/empty.gitconfig",
	"GIT_CONFIG_NOSYSTEM":                   "1",
	"GIT_CONFIG_COUNT":                      "1",
	"GIT_TEST_ASSUME_DIFFERENT_OWNER":       "0",
}

// geDroppedNames begin GIT_ and are not kept: the location names, the template, the
// parent's -c options, the quarantine, a trace and a name git does not have.
var geDroppedNames = []string{
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_INDEX_FILE",
	"GIT_NAMESPACE",
	"GIT_REFERENCE_BACKEND",
	"GIT_TEMPLATE_DIR",
	"GIT_CONFIG_PARAMETERS",
	"GIT_QUARANTINE_PATH",
	"GIT_TRACE",
	"GIT_NOT_A_GIT_VARIABLE",
}

// geLookup is Windows' lookup as the runtime gives it, over a list of entries: every
// spelling of a name reads the first entry so spelled in any letter case.
func geLookup(entries []string) func(string) (string, bool) {
	return func(name string) (string, bool) {
		for _, kv := range entries {
			k, v, _ := strings.Cut(kv, "=")
			if strings.EqualFold(k, name) {
				return v, true
			}
		}
		return "", false
	}
}

func geSortedEnv(list []string) []string {
	out := append([]string{}, list...)
	sort.Strings(out)
	return out
}

func TestInheritedEnvForGitTheInheritedEnvironmentKeepsEachListedNameAndDropsEveryOtherGITName(t *testing.T) {
	listed := []string{}
	for name := range mountsKeptGitEnv {
		listed = append(listed, name)
	}
	names := []string{}
	for name := range geKeptNames {
		names = append(names, name)
	}
	if !reflect.DeepEqual(geSortedEnv(listed), geSortedEnv(names)) {
		t.Fatalf("the kept list is the 41 names:\n got  %v\n want %v", geSortedEnv(listed), geSortedEnv(names))
	}
	kept := []string{"GIT_CONFIG_KEY_12=alias.x", "GIT_CONFIG_VALUE_12=!true"}
	for name, value := range geKeptNames {
		kept = append(kept, name+"="+value)
	}
	passing := []string{"HOME=/home/leji", "PATH=/usr/bin", "SSH_AUTH_SOCK=/tmp/agent.sock", "https_proxy=http://proxy.invalid:3128"}
	input := append(append([]string{}, kept...), "GIT_CONFIG_KEY_X=a", "GIT_CONFIG_VALUE_=b", "GIT_CONFIG_KEY_1X=c")
	for _, name := range geDroppedNames {
		input = append(input, name+"=dropped")
	}
	input = append(input, passing...)
	copied := append([]string{}, input...)
	want := geSortedEnv(append(append([]string{}, kept...), passing...))
	for _, platform := range []string{"linux", "darwin", "win32"} {
		t.Run(platform+": the kept names and both families, with their values; nothing else that begins GIT_", func(t *testing.T) {
			got := inheritedEnvForGit(input, geLookup(input), platform == "win32")
			if !reflect.DeepEqual(geSortedEnv(got), want) {
				t.Fatalf("the environment:\n got  %v\n want %v", geSortedEnv(got), want)
			}
			if !reflect.DeepEqual(input, copied) {
				t.Fatalf("the input is not changed")
			}
		})
	}

	rows := []struct {
		name              string
		entries           []string
		onWindows, others []string
	}{
		{"a kept name in another letter case", []string{`Git_Ceiling_Directories=C:\host`}, []string{`GIT_CEILING_DIRECTORIES=C:\host`}, []string{`Git_Ceiling_Directories=C:\host`}},
		{"two spellings of a kept name", []string{`git_ceiling_directories=C:\first`, `GIT_CEILING_DIRECTORIES=C:\second`}, []string{`GIT_CEILING_DIRECTORIES=C:\first`}, []string{`git_ceiling_directories=C:\first`, `GIT_CEILING_DIRECTORIES=C:\second`}},
		{"a transport name in lower case", []string{"git_ssh_command=ssh -i key"}, []string{"GIT_SSH_COMMAND=ssh -i key"}, []string{"git_ssh_command=ssh -i key"}},
		{"a configuration pair in lower case", []string{"git_config_key_3=core.x"}, []string{"GIT_CONFIG_KEY_3=core.x"}, []string{"git_config_key_3=core.x"}},
		{"a location name in another letter case", []string{`Git_Dir=C:\other`}, []string{}, []string{`Git_Dir=C:\other`}},
		{"names that do not begin GIT_, and Windows' own drive entry", []string{`Path=C:\bin`, `=C:=C:\work`}, []string{`Path=C:\bin`, `=C:=C:\work`}, []string{`Path=C:\bin`, `=C:=C:\work`}},
		{"a name that does not begin GIT_: __proto__", []string{"__proto__=value"}, []string{"__proto__=value"}, []string{"__proto__=value"}},
	}
	for _, r := range rows {
		t.Run("win32, on a stand-in for its environment: "+r.name, func(t *testing.T) {
			got := inheritedEnvForGit(r.entries, geLookup(r.entries), true)
			if !reflect.DeepEqual(geSortedEnv(got), geSortedEnv(r.onWindows)) {
				t.Fatalf("got %v, want %v", got, r.onWindows)
			}
		})
		t.Run("linux: "+r.name, func(t *testing.T) {
			got := inheritedEnvForGit(r.entries, geLookup(r.entries), false)
			if !reflect.DeepEqual(geSortedEnv(got), geSortedEnv(r.others)) {
				t.Fatalf("got %v, want %v", got, r.others)
			}
		})
	}
}
