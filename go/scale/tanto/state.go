/*
© 2025 Sharon Aicler (saichler@gmail.com)

Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
You may obtain a copy of the License at:

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package main

import (
	"encoding/json"
	"fmt"
	"os"
	"sync"
)

// State is what the setup steps leave for the next ones: per user, the bearer
// token (login) and the prepared Tanto conversation (prepare).
type State struct {
	mu    sync.Mutex
	path  string
	Users map[string]*UserState `json:"users"`
}

type UserState struct {
	Token string `json:"token,omitempty"`
	Conv  string `json:"conv,omitempty"`
	// Convs are the user's open Tanto chats (-chats), each running its
	// script in a cycle.
	Convs []string `json:"convs,omitempty"`
}

func LoadState(path string) (*State, error) {
	s := &State{path: path, Users: map[string]*UserState{}}
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, s); err != nil {
		return nil, fmt.Errorf("state %s: %w", path, err)
	}
	if s.Users == nil {
		s.Users = map[string]*UserState{}
	}
	return s, nil
}

func (s *State) Get(userId string) *UserState {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.Users[userId]
	if u == nil {
		u = &UserState{}
		s.Users[userId] = u
	}
	return u
}

func (s *State) Update(userId string, fn func(u *UserState)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.Users[userId]
	if u == nil {
		u = &UserState{}
		s.Users[userId] = u
	}
	fn(u)
}

func (s *State) Save() error {
	s.mu.Lock()
	data, err := json.MarshalIndent(s, "", " ")
	s.mu.Unlock()
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}
